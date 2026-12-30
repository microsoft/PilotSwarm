/**
 * Unit tests for Opus code review 1 fixes (P01-P16) on Windows ToolsSandbox:
 *  - P01: Windows-only list_powershell / write_powershell exclusions; Linux unchanged
 *  - P02: One-model-family check gated to sandboxOs === "windows" (Linux allows co-admitted grep/rg)
 *  - P03 / P06: Same-revision repin checks ONLY sandboxOs & builtInToolsDigest (legacy Linux & old ["powershell"] snapshots pass)
 *  - P04: Running allocation verifies OS & builtInToolsDigest against pinned profileSnapshot
 *  - P07: Windows session open refuses nested or case-colliding workspace folders (per-call defense in depth kept)
 *  - P08: Segment-by-segment ASCII-only case folding, non-ASCII mount mismatch refused, rebuilt by segment count
 *  - P09: Extended Windows reserved names (COM0, LPT0, COM¹²³, LPT¹²³, CONIN$, CONOUT$, "NUL .txt")
 *  - P10: In-walk directory-fd O_NOFOLLOW case checks (refusing intermediate symlinks) + post-create parent recheck
 *  - P11: Managed onPreToolUse denies child-session calls to any PowerShell name
 *  - P12: Windows routing refuses bash / read_bash / stop_bash / list_bash
 *  - P13: Dynamic Windows prompt hint ("PowerShell 7", edit vs apply_patch)
 *  - P14: Old Worker Windows snapshot missing sandboxOs & digest refused with clear PROFILE_UNAVAILABLE
 *  - P15: Managed built-in override fallback handler throws FORBIDDEN (Linux-visible fail-closed change)
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
    MANAGED_KNOWN_BUILT_IN_TOOL_NAMES,
    WINDOWS_EXTRA_KNOWN_BUILT_IN_TOOL_NAMES,
    MANAGED_WINDOWS_SANDBOX_HINT,
    ToolsSandboxDispatcher,
    ToolsSandboxError,
    ToolsSandboxProviderError,
    ToolsSandboxProviderRegistry,
    FilesystemArtifactStore,
    buildToolsSandboxRoutingTable,
    buildToolsSandboxCatalogRef,
    computeToolsSandboxBuiltInToolsDigest,
    computeToolsSandboxCatalogDigest,
    buildToolsSandboxProfileSnapshot,
    checkToolsSandboxProfileRepinCompatibility,
    checkToolsSandboxSameRevisionCompatibility,
    composeManagedCliExcludedTools,
    createManagedBuiltInOverrideHandler,
    formatManagedBuiltInToolHint,
    withManagedBuiltInToolHint,
    SessionManager,
    findOverlappingWorkerRoots,
    translateWindowsSandboxPathForWorker,
    verifyWindowsSandboxWorkerPathCase,
} from "../../dist/index.js";
import { createArtifactTools, writeManagedFileAtomicNoFollow } from "../../dist/artifact-tools.js";
import { resolveToolsSandboxExecutorCapabilities } from "../../dist/worker.js";
import { readLoadFiles } from "../../dist/workspace-loads.js";
import {
    InMemoryManagedToolCallJournalStore,
    InMemoryToolsSandboxWriterLeaseStore,
    createInMemoryToolsSandboxStores,
} from "../../dist/testing/index.js";

const linuxOnlyProcFdWalk = process.platform !== "linux"
    && "directory-fd O_NOFOLLOW/O_DIRECTORY case verification (/proc/self/fd) requires a Linux Worker host";
const linuxOnlyManagedFileCommit = process.platform !== "linux"
    && "managed artifact open-time O_NOFOLLOW confinement (/proc/self/fd) and POSIX inode/linkSync commit require a Linux Worker host";

const WINDOWS_PS_DEFS_V1 = [
    {
        name: "powershell",
        description: "Run a PowerShell 7 command.",
        inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
    },
    {
        name: "read_powershell",
        description: "Read background PowerShell output.",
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

const WINDOWS_PS_DEFS_V2 = [
    {
        ...WINDOWS_PS_DEFS_V1[0],
        description: "Run a PowerShell 7 command (updated description).",
    },
    ...WINDOWS_PS_DEFS_V1.slice(1),
];

const LINUX_BINDING = {
    kind: "dedicated",
    sandboxId: "sbx-lin-rv1",
    allocationId: "alloc-lin-rv1",
    providerId: "prov-lin",
    profileId: "lin-bash",
    profileRevision: "r1",
    ownerId: "dev:alice",
    lifetime: "dedicated",
    membershipState: "active",
};

const WINDOWS_BINDING = {
    kind: "dedicated",
    sandboxId: "sbx-win-rv1",
    allocationId: "alloc-win-rv1",
    providerId: "prov-win",
    profileId: "win-pwsh",
    profileRevision: "r1",
    ownerId: "dev:alice",
    lifetime: "dedicated",
    membershipState: "active",
};

describe("P01 & P02 & P12: Windows-only exclusions, single-family enforcement, and bash omission", () => {
    it("P01: adds list_powershell and write_powershell exclusions ONLY when sandboxOs === 'windows'", () => {
        assert.deepEqual([...WINDOWS_EXTRA_KNOWN_BUILT_IN_TOOL_NAMES].sort(), ["list_powershell", "write_powershell"]);
        const offered = [
            { name: "view", description: "View", inputSchema: { type: "object", properties: {} } },
            { name: "bash", description: "Bash", inputSchema: { type: "object", properties: {} } },
        ];
        const linuxTable = buildToolsSandboxRoutingTable({
            binding: LINUX_BINDING,
            workerBuiltInNames: ["view", "bash"],
            registeredTools: [],
            systemToolNames: ["wait"],
            mcpServers: {},
            grants: { allowedTools: null },
            executorCapabilities: { tools: ["view", "bash"], builtInTools: offered, sandboxOs: "linux" },
        });
        assert.equal(linuxTable.excludedBuiltInTools.includes("list_powershell"), false);
        assert.equal(linuxTable.excludedBuiltInTools.includes("write_powershell"), false);
        const linExcludedWithNative = composeManagedCliExcludedTools({
            nativeEnabled: true,
            routingTable: linuxTable,
            managedNativeTasksAdmitted: true,
            managedRuntimeBuiltInNames: ["view", "bash"],
        });
        assert.equal(linExcludedWithNative.includes("list_powershell"), false);
        assert.equal(linExcludedWithNative.includes("write_powershell"), false);
        assert.equal(linExcludedWithNative.includes("builtin:list_powershell"), false);
        assert.equal(linExcludedWithNative.includes("builtin:write_powershell"), false);

        const winTable = buildToolsSandboxRoutingTable({
            binding: WINDOWS_BINDING,
            workerBuiltInNames: ["view", "bash"],
            registeredTools: [],
            systemToolNames: ["wait"],
            mcpServers: {},
            grants: { allowedTools: null },
            executorCapabilities: {
                tools: ["view", "powershell"],
                builtInTools: [offered[0], WINDOWS_PS_DEFS_V1[0]],
                sandboxOs: "windows",
            },
        });
        assert.equal(winTable.excludedBuiltInTools.includes("list_powershell"), true);
        assert.equal(winTable.excludedBuiltInTools.includes("write_powershell"), true);
        const winExcludedWithNative = composeManagedCliExcludedTools({
            nativeEnabled: true,
            routingTable: winTable,
            managedNativeTasksAdmitted: true,
            managedRuntimeBuiltInNames: ["view", "bash"],
        });
        assert.equal(winExcludedWithNative.includes("list_powershell"), true);
        assert.equal(winExcludedWithNative.includes("write_powershell"), true);
        assert.equal(winExcludedWithNative.includes("builtin:list_powershell"), true);
        assert.equal(winExcludedWithNative.includes("builtin:write_powershell"), true);
    });

    it("P02 (updated for provider-owned discovery): rejects mixed Standard and Codex markers in a single provider offer on BOTH Linux and Windows", () => {
        const mixedOffered = [
            { name: "view", description: "View", inputSchema: { type: "object", properties: {} } },
            { name: "edit", description: "Edit", inputSchema: { type: "object", properties: {} } },
            { name: "grep", description: "Grep", inputSchema: { type: "object", properties: {} } },
            { name: "apply_patch", description: "Patch", inputSchema: { type: "object", properties: {} } },
            { name: "rg", description: "Rg", inputSchema: { type: "object", properties: {} } },
            { name: "bash", description: "Bash", inputSchema: { type: "object", properties: {} } },
        ];
        // Both Linux and Windows reject mixing Standard and Codex markers in one provider offer
        assert.throws(
            () => buildToolsSandboxRoutingTable({
                binding: LINUX_BINDING,
                workerBuiltInNames: ["view", "edit", "grep", "bash"],
                registeredTools: [],
                systemToolNames: ["wait"],
                mcpServers: {},
                grants: { allowedTools: null },
                executorCapabilities: {
                    tools: ["view", "edit", "grep", "apply_patch", "rg", "bash"],
                    builtInTools: mixedOffered,
                    sandboxOs: "linux",
                },
            }),
            (err) => err instanceof ToolsSandboxError && err.code === "INVALID_INPUT" && /model tool families/i.test(err.message),
        );

        assert.throws(
            () => buildToolsSandboxRoutingTable({
                binding: WINDOWS_BINDING,
                workerBuiltInNames: ["view", "edit", "grep", "bash"],
                registeredTools: [],
                systemToolNames: ["wait"],
                mcpServers: {},
                grants: { allowedTools: null },
                executorCapabilities: {
                    tools: ["view", "edit", "grep", "apply_patch", "rg", "powershell"],
                    builtInTools: [...mixedOffered.slice(0, 5), WINDOWS_PS_DEFS_V1[0]],
                    sandboxOs: "windows",
                },
            }),
            (err) => err instanceof ToolsSandboxError && err.code === "INVALID_INPUT" && /model tool families/i.test(err.message),
        );
    });

    it("P12: refuses omitted bash tools on Windows even when Worker CLI lists bash", () => {
        const viewDesc = { name: "view", description: "View", inputSchema: { type: "object", properties: {} } };
        const table = buildToolsSandboxRoutingTable({
            binding: WINDOWS_BINDING,
            workerBuiltInNames: ["view", "bash", "read_bash", "stop_bash", "list_bash"],
            registeredTools: [{ name: "bash", source: "registered", sandboxExecutionClass: "write" }],
            systemToolNames: ["wait"],
            mcpServers: {},
            grants: { allowedTools: null },
            executorCapabilities: {
                tools: ["view", "powershell"],
                builtInTools: [viewDesc, WINDOWS_PS_DEFS_V1[0]],
                sandboxOs: "windows",
            },
        });
        for (const name of ["bash", "read_bash", "stop_bash", "list_bash"]) {
            const route = table.routeFor(name);
            assert.equal(route.route, "refuse", `${name} must be refused on Windows`);
            assert.equal(table.excludedBuiltInTools.includes(name), true, `${name} must be excluded on Windows`);
            assert.equal(table.admittedManagedBuiltIns.some((t) => t.name === name), false);
        }
        assert.equal(table.routeFor("powershell").route, "managed_write");
        assert.equal(table.routeFor("view").route, "managed_read");
    });
});

describe("P03 & P04 & P06 & P14: Same-revision W29-only repin, running-allocation check, and old-Worker snapshots", () => {
    it("P03: a legacy Linux snapshot without a digest starts again under the same revision, while other walls refuse", async () => {
        const profileR1 = {
            profileId: "lin-bash",
            revision: "r1",
            label: "Linux Bash",
            accessSummary: "Kata VM",
            modes: ["dedicated"],
            available: true,
            programs: ["bash"],
            supportsBackground: true,
        };
        // Snapshot pinned with older tools on the SAME revision (no sandboxOs, no builtInToolsDigest)
        const legacySnapshot = {
            revision: "r1",
            accessSummary: "Kata VM",
            modes: ["dedicated"],
            programs: ["bash"],
            supportsBackground: true,
            tools: ["bash", "view"],
            supportsScripts: false,
        };

        let listedProfiles = [profileR1];
        let returnedCaps = {
            tools: ["bash", "view", "grep"],
            mcpServers: [],
            supportsScripts: true,
        };
        const provider = {
            id: "prov-p03",
            async listProfiles() { return listedProfiles; },
            async getExecutorCapabilities() { return returnedCaps; },
            async acquire(req) {
                return {
                    kind: "managed",
                    startId: "s-1",
                    catalogDigest: req.catalog.digest,
                    workspaceRevision: "w1",
                    sandbox: {
                        async invoke(call) { return { callId: call.ref.callId, ref: call.ref, result: "ok", jobTreeState: "exited" }; },
                        async lookup() { return { status: "unknown", jobTreeState: "unknown" }; },
                        async cancel() { return { cancelled: true, jobTreeState: "exited" }; },
                        async readOutput() { return { chunk: "", eof: true, nextOffset: 0 }; },
                    },
                };
            },
            async releaseSession() {}, async stop() {}, async release() {},
            async reconcile() { return { found: 0, cleaned: 0, lost: [] }; },
        };

        // Same revision: succeeds in worker.ts (cc094c7 behavior preserved for Linux)
        const resolved = await resolveToolsSandboxExecutorCapabilities(provider, {
            providerId: provider.id,
            profileId: "lin-bash",
            profileRevision: "r1",
            allocationId: null,
            lifetime: "dedicated",
            profileSnapshot: legacySnapshot,
        });
        assert.deepEqual(resolved.tools, ["bash", "view", "grep"]);
        await assert.rejects(() => resolveToolsSandboxExecutorCapabilities(provider, {
            providerId: provider.id,
            profileId: "lin-bash",
            profileRevision: "r1",
            allocationId: null,
            lifetime: "dedicated",
            profileSnapshot: { ...legacySnapshot, accessSummary: "Old Isolation Text" },
        }), (err) => err.code === "PROFILE_UNAVAILABLE" && /declared isolation changed/.test(err.message));

        // Same revision: succeeds in ToolsSandboxDispatcher
        const providers = new ToolsSandboxProviderRegistry();
        providers.register(provider);
        const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();
        authority.registerDedicatedSandbox({
            sandboxId: "sbx-p03-same",
            ownerId: "dev:alice",
            providerId: provider.id,
            profileId: "lin-bash",
            profileRevision: "r1",
            profileSnapshot: legacySnapshot,
            workspaceRef: "ws:p03",
            workspaceRevision: "w1",
        });
        authority.bindSession({ sessionId: "sess-p03-same", lifetimeId: "life-p03", kind: "dedicated", sandboxId: "sbx-p03-same" });
        const dispatcher = new ToolsSandboxDispatcher({ providers, authority, journal, writerLeases, ownerId: "dev:alice" });
        const p03Tools = [{ name: "view", inputSchema: { type: "object", properties: {} } }];
        const invokeRes = await dispatcher.invoke({
            sessionId: "sess-p03-same",
            role: "agent",
            callId: "call-p03-1",
            turnId: "t1",
            sourceCallId: "sc1",
            name: "view",
            arguments: {},
            executionClass: "read",
            catalog: {
                ref: buildToolsSandboxCatalogRef("lin-bash", "r1", "v1"),
                digest: computeToolsSandboxCatalogDigest(p03Tools),
                tools: p03Tools,
            },
            workspace: {
                workspaceRef: "ws:p03",
                revision: "w1",
                folders: [{ name: "work", sourceRef: "src:w", checkoutRef: "chk:w", readOnly: false, required: true }],
                workingDirectory: { folder: "work", relativePath: "" },
            },
        });
        assert.equal(invokeRes.result, "ok");

        // Across revisions (r1 -> r2): full legacy repin check STILL rejects tools/isolation drift!
        listedProfiles = [{ ...profileR1, revision: "r2" }];
        await assert.rejects(
            () => resolveToolsSandboxExecutorCapabilities(provider, {
                providerId: provider.id,
                profileId: "lin-bash",
                profileRevision: "r1",
                allocationId: null,
                lifetime: "dedicated",
                profileSnapshot: legacySnapshot,
            }),
            (err) => err instanceof ToolsSandboxProviderError
                && err.code === "PROFILE_UNAVAILABLE"
                && err.retryable === false,
        );
    });

    it("P06 (updated for provider-owned discovery): minimal provider omitting getExecutorCapabilities resolves to empty tools (no programs synthesis) and keeps same-revision legacy snapshots working", async () => {
        const profile = {
            profileId: "legacy-pwsh",
            revision: "r1",
            label: "Legacy PowerShell",
            accessSummary: "Standard",
            modes: ["dedicated"],
            available: true,
            programs: ["pwsh"],
            supportsBackground: true,
        };
        const oldWorkerSnapshot = {
            revision: "r1",
            accessSummary: "Standard",
            modes: ["dedicated"],
            programs: ["pwsh"],
            supportsBackground: true,
            tools: ["powershell"],
            supportsScripts: false,
        };
        const provider = {
            id: "prov-p06",
            async listProfiles() { return [profile]; },
            async acquire() { throw new Error("unused"); },
            async releaseSession() {}, async stop() {}, async release() {},
            async reconcile() { return { found: 0, cleaned: 0, lost: [] }; },
        };
        const caps = await resolveToolsSandboxExecutorCapabilities(provider, {
            providerId: provider.id,
            profileId: "legacy-pwsh",
            profileRevision: "r1",
            allocationId: null,
            lifetime: "dedicated",
            profileSnapshot: oldWorkerSnapshot,
        });
        assert.deepEqual(caps.tools, []);
        assert.equal(caps.builtInTools, undefined);
    });

    it("P04: running allocation refuses silent OS or built-in definition digest changes against pinned profileSnapshot", async () => {
        const profile = {
            profileId: "win-pwsh",
            revision: "r1",
            label: "Windows PowerShell",
            accessSummary: "Windows container",
            modes: ["dedicated"],
            available: true,
            programs: ["pwsh"],
            supportsBackground: true,
        };
        const pinnedCaps = {
            tools: ["view", "powershell", "read_powershell", "stop_powershell", "list_powershell"],
            builtInTools: WINDOWS_PS_DEFS_V1,
            builtInToolsDigest: computeToolsSandboxBuiltInToolsDigest(WINDOWS_PS_DEFS_V1),
            builtInToolsVersion: "win-v1",
            sandboxOs: "windows",
            mcpServers: [],
            supportsScripts: false,
        };
        const pinnedSnapshot = buildToolsSandboxProfileSnapshot(profile, pinnedCaps);

        let currentRunningCaps = pinnedCaps;
        const provider = {
            id: "prov-p04",
            async listProfiles() { return [profile]; },
            async getExecutorCapabilities() { return currentRunningCaps; },
            async acquire() { throw new Error("unused"); },
            async releaseSession() {}, async stop() {}, async release() {},
            async reconcile() { return { found: 0, cleaned: 0, lost: [] }; },
        };

        // Matching running allocation succeeds
        const okCaps = await resolveToolsSandboxExecutorCapabilities(provider, {
            providerId: provider.id,
            profileId: "win-pwsh",
            profileRevision: "r1",
            allocationId: "alloc-live-1",
            lifetime: "dedicated",
            profileSnapshot: pinnedSnapshot,
        });
        assert.equal(okCaps.sandboxOs, "windows");

        // Provider mutates OS on running allocation -> PROFILE_UNAVAILABLE (not retryable)
        currentRunningCaps = { ...pinnedCaps, sandboxOs: "linux", builtInTools: undefined };
        await assert.rejects(
            () => resolveToolsSandboxExecutorCapabilities(provider, {
                providerId: provider.id,
                profileId: "win-pwsh",
                profileRevision: "r1",
                allocationId: "alloc-live-1",
                lifetime: "dedicated",
                profileSnapshot: pinnedSnapshot,
            }),
            (err) => err instanceof ToolsSandboxProviderError
                && err.code === "PROFILE_UNAVAILABLE"
                && err.retryable === false
                && /sandbox OS changed/i.test(err.message)
                && /new session/i.test(err.message),
        );

        // Provider mutates built-in definitions digest on running allocation -> PROFILE_UNAVAILABLE (not retryable)
        currentRunningCaps = {
            ...pinnedCaps,
            builtInTools: WINDOWS_PS_DEFS_V2,
            builtInToolsDigest: computeToolsSandboxBuiltInToolsDigest(WINDOWS_PS_DEFS_V2),
        };
        await assert.rejects(
            () => resolveToolsSandboxExecutorCapabilities(provider, {
                providerId: provider.id,
                profileId: "win-pwsh",
                profileRevision: "r1",
                allocationId: "alloc-live-1",
                lifetime: "dedicated",
                profileSnapshot: pinnedSnapshot,
            }),
            (err) => err instanceof ToolsSandboxProviderError
                && err.code === "PROFILE_UNAVAILABLE"
                && err.retryable === false
                && /tool definitions changed/i.test(err.message)
                && /new session/i.test(err.message),
        );
    });

    it("P14: old Worker Windows profile snapshot without sandboxOs or digest is refused cleanly with PROFILE_UNAVAILABLE", async () => {
        const winProfile = {
            profileId: "win-pwsh",
            revision: "r1",
            label: "Windows PowerShell",
            accessSummary: "Windows container",
            modes: ["dedicated"],
            available: true,
            programs: ["pwsh"],
            supportsBackground: true,
        };
        // Snapshot written by an older pre-Windows Worker: no sandboxOs, no builtInToolsDigest
        const oldWorkerWinSnapshot = {
            revision: "r1",
            accessSummary: "Windows container",
            modes: ["dedicated"],
            programs: ["pwsh"],
            supportsBackground: true,
            tools: ["powershell"],
            supportsScripts: false,
        };
        const newWinCaps = {
            tools: ["view", "powershell", "read_powershell", "stop_powershell", "list_powershell"],
            builtInTools: WINDOWS_PS_DEFS_V1,
            builtInToolsVersion: "win-v1",
            sandboxOs: "windows",
            mcpServers: [],
            supportsScripts: false,
        };
        const provider = {
            id: "prov-p14",
            async listProfiles() { return [winProfile]; },
            async getExecutorCapabilities() { return newWinCaps; },
            async acquire() { throw new Error("should not acquire"); },
            async releaseSession() {}, async stop() {}, async release() {},
            async reconcile() { return { found: 0, cleaned: 0, lost: [] }; },
        };

        // Direct compatibility helper
        const compat = checkToolsSandboxSameRevisionCompatibility({
            pinned: oldWorkerWinSnapshot,
            candidateCaps: newWinCaps,
        });
        assert.equal(compat.compatible, false);
        if (!compat.compatible) {
            assert.match(compat.reason, /sandbox OS changed from "linux" to "windows"/i);
        }

        // Stopped-session repin refused cleanly
        await assert.rejects(
            () => resolveToolsSandboxExecutorCapabilities(provider, {
                providerId: provider.id,
                profileId: "win-pwsh",
                profileRevision: "r1",
                allocationId: null,
                lifetime: "dedicated",
                profileSnapshot: oldWorkerWinSnapshot,
            }),
            (err) => err instanceof ToolsSandboxProviderError
                && err.code === "PROFILE_UNAVAILABLE"
                && err.retryable === false
                && /sandbox OS changed/i.test(err.message),
        );

        // Running-allocation open also refused cleanly
        await assert.rejects(
            () => resolveToolsSandboxExecutorCapabilities(provider, {
                providerId: provider.id,
                profileId: "win-pwsh",
                profileRevision: "r1",
                allocationId: "alloc-old-worker",
                lifetime: "dedicated",
                profileSnapshot: oldWorkerWinSnapshot,
            }),
            (err) => err instanceof ToolsSandboxProviderError
                && err.code === "PROFILE_UNAVAILABLE"
                && err.retryable === false
                && /sandbox OS changed/i.test(err.message),
        );
    });
});

describe("P08 & P09 & P10: Windows path folding, extended reserved names, and in-walk FD case verification", () => {
    it("P08: folds mount-point prefix segment-by-segment using ASCII-only folding and refuses non-ASCII case differences", () => {
        const roots = ["/ws/git/Box-42", "/ws/Café", "/ws/İst"];

        // ASCII case differences in mount prefix rebuild from segment counts cleanly
        assert.deepEqual(
            translateWindowsSandboxPathForWorker("c:\\WS\\GIT\\box-42\\src\\App.ts", roots),
            { ok: true, workerPath: "/ws/git/Box-42/src/App.ts", translated: true },
        );

        // Exact non-ASCII segment with ASCII difference in earlier segment succeeds
        assert.deepEqual(
            translateWindowsSandboxPathForWorker("C:\\WS\\Café\\notes.md", roots),
            { ok: true, workerPath: "/ws/Café/notes.md", translated: true },
        );

        // Non-ASCII case difference in mount prefix (`Café` vs `CAFÉ`, where `é` vs `É` is non-ASCII) is REFUSED
        const cafeDiff = translateWindowsSandboxPathForWorker("C:\\ws\\CAFÉ\\notes.md", roots);
        assert.equal(cafeDiff.ok, false);
        if (!cafeDiff.ok) assert.match(cafeDiff.error, /non-ASCII case difference/i);

        // Turkish dotted `İ` whose JS `.toLowerCase()` changes string length (`İ` -> `i\u0307`)
        // must be refused cleanly without character-offset slicing or sibling path mangling
        const turkishDiff = translateWindowsSandboxPathForWorker("C:\\ws\\i\u0307st\\file.txt", roots);
        assert.equal(turkishDiff.ok, false);
        if (!turkishDiff.ok) assert.match(turkishDiff.error, /non-ASCII case difference/i);

        // Same check on POSIX-form absolute input
        const turkishPosix = translateWindowsSandboxPathForWorker("/ws/i\u0307st/file.txt", roots);
        assert.equal(turkishPosix.ok, false);
        if (!turkishPosix.ok) assert.match(turkishPosix.error, /non-ASCII case difference/i);

        // Non-ASCII case-colliding declared roots are rejected by findOverlappingWorkerRoots
        assert.deepEqual(
            findOverlappingWorkerRoots(["/ws/Café", "/ws/café"]),
            ["/ws/Café", "/ws/café"],
        );
    });

    it("P09: rejects COM0, LPT0, superscript COM¹²³/LPT¹²³, CONIN$, CONOUT$, and spaces-before-dot forms", () => {
        const roots = ["/ws/work"];
        const reservedForms = [
            "COM0",
            "com0.txt",
            "LPT0",
            "lpt0.log",
            "COM\u00b9",
            "COM\u00b2",
            "COM\u00b3",
            "com\u00b9.txt",
            "LPT\u00b9",
            "LPT\u00b2",
            "LPT\u00b3",
            "lpt\u00b3.bin",
            "CONIN$",
            "conin$.txt",
            "CONOUT$",
            "conout$.log",
            "NUL .txt",
            "CON   .log",
            "COM0 .bin",
            "COM\u00b9 .txt",
            "LPT0  .out",
            "CONIN$ .txt",
        ];
        for (const name of reservedForms) {
            const winRes = translateWindowsSandboxPathForWorker(`C:\\ws\\work\\${name}`, roots);
            assert.equal(winRes.ok, false, `Windows path with reserved name ${JSON.stringify(name)} must be refused`);
            if (!winRes.ok) assert.match(winRes.error, /reserved Windows device name/i, `Error for ${name}`);

            const posixRes = translateWindowsSandboxPathForWorker(`/ws/work/${name}`, roots);
            assert.equal(posixRes.ok, false, `POSIX path with reserved name ${JSON.stringify(name)} must be refused`);
            if (!posixRes.ok) assert.match(posixRes.error, /reserved Windows device name/i, `POSIX error for ${name}`);
        }

        // Valid lookalike names must remain allowed
        for (const okName of ["COM10.txt", "LPT10.log", "CONSOLE.txt", "CONIN.txt", "NUL_file.txt", "normal .txt"]) {
            const res = translateWindowsSandboxPathForWorker(`C:\\ws\\work\\${okName}`, roots);
            assert.equal(res.ok, true, `Valid filename ${JSON.stringify(okName)} should be allowed`);
        }
    });

    it("P10: enforces O_NOFOLLOW during directory-fd case walk (rejects intermediate symlink) and re-checks parent dir after create", { skip: linuxOnlyProcFdWalk }, async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ps-win-p10-"));
        try {
            const rootDir = path.join(tmp, "work");
            const outsideDir = path.join(tmp, "outside");
            fs.mkdirSync(rootDir, { recursive: true });
            fs.mkdirSync(outsideDir, { recursive: true });
            fs.writeFileSync(path.join(outsideDir, "secret.txt"), "secret");
            fs.symlinkSync(outsideDir, path.join(rootDir, "linkdir"));

            // 1. Direct verifyWindowsSandboxWorkerPathCase rejects intermediate symlink (does not follow it)
            const directCheck = verifyWindowsSandboxWorkerPathCase(rootDir, ["linkdir", "secret.txt"]);
            assert.equal(directCheck.ok, false);
            if (!directCheck.ok) assert.match(directCheck.error, /symlink|non-directory/i);

            // 2. readLoadFiles with strictNoFollow + windowsCaseCheck rejects intermediate symlink AND case mismatch/ambiguity
            const skillsDir = path.join(rootDir, "Skills");
            fs.mkdirSync(path.join(skillsDir, "MySkill"), { recursive: true });
            fs.writeFileSync(path.join(skillsDir, "MySkill", "SKILL.md"), "---\nname: my-skill\n---\nBody\n");
            const folder = { root: "work", rootPath: rootDir, path: rootDir };

            const okRead = await readLoadFiles(
                [{ kind: "skill", absolute: path.join(skillsDir, "MySkill"), folder }],
                { strictNoFollow: true, windowsCaseCheck: true },
            );
            assert.equal(okRead[0]?.ok, true);

            const mismatchRead = await readLoadFiles(
                [{ kind: "skill", absolute: path.join(rootDir, "skills", "MySkill"), folder }],
                { strictNoFollow: true, windowsCaseCheck: true },
            );
            assert.equal(mismatchRead[0]?.ok, false);
            if (!mismatchRead[0]?.ok) assert.match(mismatchRead[0].reason, /does not match existing entry/i);

            const symlinkRead = await readLoadFiles(
                [{ kind: "agent", absolute: path.join(rootDir, "linkdir", "secret.txt"), folder }],
                { strictNoFollow: true, windowsCaseCheck: true },
            );
            assert.equal(symlinkRead[0]?.ok, false);
            if (!symlinkRead[0]?.ok) assert.match(symlinkRead[0].reason, /symbolic link/i);

            // 3. Concurrent case-collision detection AFTER create/rename on read_artifact({ toFile })
            const artDir = path.join(tmp, "artifacts");
            fs.mkdirSync(artDir, { recursive: true });
            const blobStore = new FilesystemArtifactStore(artDir);
            const journal = new InMemoryManagedToolCallJournalStore();
            const writerLeases = new InMemoryToolsSandboxWriterLeaseStore({ journal });
            const look = writerLeases.transition.bind(writerLeases);
            const targetSubdir = path.join(rootDir, "sub");
            fs.mkdirSync(targetSubdir, { recursive: true });

            // Upload an artifact first
            await blobStore.uploadArtifact("sess-p10", "race.txt", Buffer.from("worker-payload", "utf8"), "text/plain");
            const tools = createArtifactTools({ blobStore });
            const readArt = tools.find((t) => t.name === "read_artifact");
            const winCtx = {
                durableSessionId: "sess-p10",
                isManagedToolsSandbox: true,
                toolsSandboxArtifacts: {
                    bindingKind: "dedicated",
                    sandboxOs: "windows",
                    workspace: {
                        workspaceRef: "ws:p10",
                        revision: "w1",
                        folders: [{ name: "work", sourceRef: "src:w", checkoutRef: "chk:p10", readOnly: false, required: true }],
                        workingDirectory: { folder: "work", relativePath: "" },
                    },
                    folderRoots: { work: rootDir },
                    authorizedRoots: [rootDir],
                    writerLeases,
                    holder: { sandboxId: "sbx-p10", sessionId: "sess-p10", lifetimeId: "life-p10", role: "control", ownerId: "dev:alice", allocationId: "alloc-1" },
                },
            };
            // A process in the sandbox creates `OUT.txt` right before the Worker commits `out.txt`.
            writerLeases.transition = async (req) => {
                fs.writeFileSync(path.join(targetSubdir, "OUT.txt"), "sandbox-raced");
                return look(req);
            };

            const raw = await readArt.handler({
                sessionId: "sess-p10",
                filename: "race.txt",
                toFile: `C:${targetSubdir.replace(/\//g, "\\")}\\out.txt`,
            }, winCtx);
            const parsed = JSON.parse(raw);
            assert.equal(parsed.error, "PATH_OUTSIDE_WORKDIR", `Concurrent case collision must be caught and refused (got: ${raw})`);
            assert.match(parsed.message, /ambiguous|differ only by case|does not match/i);
            // r4: the case-ambiguous `out.txt` is kept (no rollback unlink by name, which could delete another
            // writer's replacement) and the save reports it written; the error names the case ambiguity.
            assert.equal(fs.readFileSync(path.join(targetSubdir, "out.txt"), "utf8"), "worker-payload");
            assert.equal(fs.existsSync(path.join(targetSubdir, "OUT.txt")), true);
            // Checkout writer lease must be cleanly released (it does not stay)
            assert.equal((await writerLeases.list()).length, 0);
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });
});

describe("P13, P15, P17, P20: Dynamic Windows hint (PowerShell 7, edit/apply_patch, no-edit drop), FORBIDDEN override, and inode-verified rollback", () => {
    it("P13 + P20: Windows hint names PowerShell 7, adapts edit vs apply_patch, and drops edit-tool clause when no edit-capable tool is admitted", () => {
        assert.equal(MANAGED_WINDOWS_SANDBOX_HINT.includes("PowerShell 7"), true);
        assert.equal(MANAGED_WINDOWS_SANDBOX_HINT.includes("edit tool"), false);
        assert.equal(MANAGED_WINDOWS_SANDBOX_HINT.includes("apply_patch"), false);

        const viewOnlyHint = formatManagedBuiltInToolHint(["view"], { sandboxOs: "windows" });
        assert.equal(viewOnlyHint?.includes("PowerShell 7"), true);
        assert.equal(viewOnlyHint?.includes("use the edit tool"), false);
        assert.equal(viewOnlyHint?.includes("use the apply_patch tool"), false);
        assert.equal(viewOnlyHint?.endsWith(MANAGED_WINDOWS_SANDBOX_HINT), true);
        assert.equal(viewOnlyHint?.includes("write with -NoNewline and explicit \\n."), true);

        const stdHint = formatManagedBuiltInToolHint(
            ["powershell", "view", "edit", "create", "glob", "grep"],
            { sandboxOs: "windows" },
        );
        assert.equal(stdHint?.includes("PowerShell 7"), true);
        assert.equal(stdHint?.includes("use the edit tool"), true);
        assert.equal(stdHint?.includes("use the apply_patch tool"), false);

        const codexHint = formatManagedBuiltInToolHint(
            ["powershell", "view", "apply_patch", "glob", "rg"],
            { sandboxOs: "windows" },
        );
        assert.equal(codexHint?.includes("PowerShell 7"), true);
        assert.equal(codexHint?.includes("use the apply_patch tool"), true);
        assert.equal(codexHint?.includes("use the edit tool"), false);
    });

    it("P17: verifies inode before rollback unlink, preserves files appearing before rename, and removes colliding empty newly-created parent dirs", { skip: linuxOnlyManagedFileCommit }, async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ps-win-p17-"));
        try {
            const rootDir = path.join(tmp, "work");
            fs.mkdirSync(rootDir, { recursive: true });

            // 1. Another writer replaces `out.txt` with a NEW inode AND creates `OUT.txt` right after renameSync:
            //    the replaced file must survive untouched (never unlinked by name alone!) and writeCommitted is true.
            const dir1 = path.join(rootDir, "case1");
            fs.mkdirSync(dir1, { recursive: true });
            const res1 = await writeManagedFileAtomicNoFollow(
                { rootPath: rootDir, mountRoot: null, folderName: "work", logicalPath: path.join(dir1, "out.txt"), parts: ["case1", "out.txt"] },
                Buffer.from("worker-bytes", "utf8"),
                undefined,
                {
                    windowsCaseCheck: true,
                    afterRename: () => {
                        const tmpOther = path.join(dir1, ".other-writer.tmp");
                        fs.writeFileSync(tmpOther, "other-writer-bytes", "utf8");
                        fs.renameSync(tmpOther, path.join(dir1, "out.txt")); // new inode replaces ours
                        fs.writeFileSync(path.join(dir1, "OUT.txt"), "case-variant", "utf8");
                    },
                },
            );
            assert.equal(res1.code, "PATH_OUTSIDE_WORKDIR");
            assert.equal(res1.writeCommitted, true);
            assert.match(String(res1.error), /replaced concurrently|case-ambiguous/i);
            assert.equal(fs.readFileSync(path.join(dir1, "out.txt"), "utf8"), "other-writer-bytes");
            assert.equal(fs.existsSync(path.join(dir1, "OUT.txt")), true);

            // 2. P23: First check found no file, then another writer creates `out.txt` during beforeCommit:
            //    linkSync fails with EEXIST, leaving the other writer's bytes untouched and reporting a conflict.
            const dir2 = path.join(rootDir, "case2");
            fs.mkdirSync(dir2, { recursive: true });
            const res2 = await writeManagedFileAtomicNoFollow(
                { rootPath: rootDir, mountRoot: null, folderName: "work", logicalPath: path.join(dir2, "out.txt"), parts: ["case2", "out.txt"] },
                Buffer.from("worker-would-overwrite", "utf8"),
                async () => {
                    fs.writeFileSync(path.join(dir2, "out.txt"), "appeared-mid-flight", "utf8");
                },
                { windowsCaseCheck: true },
            );
            assert.equal(res2.code, "PATH_OUTSIDE_WORKDIR");
            assert.equal(res2.writeCommitted, false);
            assert.match(String(res2.error), /appeared concurrently|refusing to overwrite/i);
            assert.equal(fs.readFileSync(path.join(dir2, "out.txt"), "utf8"), "appeared-mid-flight");

            // 2b. Pre-existing `out.txt` overwritten while `OUT.txt` appears concurrently:
            //     overwrite stays, writeCommitted=true, and error reports case ambiguity.
            const dir2b = path.join(rootDir, "case2b");
            fs.mkdirSync(dir2b, { recursive: true });
            fs.writeFileSync(path.join(dir2b, "out.txt"), "original-bytes", "utf8");
            const res2b = await writeManagedFileAtomicNoFollow(
                { rootPath: rootDir, mountRoot: null, folderName: "work", logicalPath: path.join(dir2b, "out.txt"), parts: ["case2b", "out.txt"] },
                Buffer.from("worker-overwrite", "utf8"),
                async () => {
                    fs.writeFileSync(path.join(dir2b, "OUT.txt"), "case-variant", "utf8");
                },
                { windowsCaseCheck: true },
            );
            assert.equal(res2b.code, "PATH_OUTSIDE_WORKDIR");
            assert.equal(res2b.writeCommitted, true);
            assert.match(String(res2b.error), /File was written, but the name is case-ambiguous/i);
            assert.equal(fs.readFileSync(path.join(dir2b, "out.txt"), "utf8"), "worker-overwrite");

            // 3. A newly created parent directory `sub` collides with `SUB` created concurrently right after mkdirSync:
            //    the empty `sub` directory created by this call is removed via rmdirSync while `SUB` survives.
            const dir3 = path.join(rootDir, "case3");
            fs.mkdirSync(dir3, { recursive: true });
            const res3 = await writeManagedFileAtomicNoFollow(
                { rootPath: rootDir, mountRoot: null, folderName: "work", logicalPath: path.join(dir3, "sub", "out.txt"), parts: ["case3", "sub", "out.txt"] },
                Buffer.from("payload", "utf8"),
                undefined,
                {
                    windowsCaseCheck: true,
                    afterMkdir: (seg) => {
                        if (seg === "sub") {
                            fs.mkdirSync(path.join(dir3, "SUB"), { mode: 0o755 });
                        }
                    },
                },
            );
            assert.equal(res3.code, "PATH_OUTSIDE_WORKDIR");
            assert.equal(fs.existsSync(path.join(dir3, "sub")), false, "colliding empty newly-created dir must be rmdir'd");
            assert.equal(fs.existsSync(path.join(dir3, "SUB")), true, "pre-existing/sibling dir must remain intact");

            // 4. P24: Linux write (windowsCaseCheck=false) where dest is swapped to a symlink during beforeCommit
            //    commits atomically via renameSync (replacing the symlink itself), byte-identical to cc094c7.
            const dir4 = path.join(rootDir, "case4-linux");
            fs.mkdirSync(dir4, { recursive: true });
            const res4 = await writeManagedFileAtomicNoFollow(
                { rootPath: rootDir, mountRoot: null, folderName: "work", logicalPath: path.join(dir4, "out.txt"), parts: ["case4-linux", "out.txt"] },
                Buffer.from("linux-commit", "utf8"),
                async () => {
                    fs.symlinkSync("/nonexistent-target", path.join(dir4, "out.txt"));
                },
                { windowsCaseCheck: false },
            );
            assert.equal(res4.error, undefined);
            assert.equal(fs.lstatSync(path.join(dir4, "out.txt")).isSymbolicLink(), false);
            assert.equal(fs.readFileSync(path.join(dir4, "out.txt"), "utf8"), "linux-commit");
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("P15: managed built-in override handler without active dispatcher fails closed with FORBIDDEN", async () => {
        const bashHandler = createManagedBuiltInOverrideHandler("bash");
        await assert.rejects(
            () => bashHandler(),
            (err) => err instanceof ToolsSandboxError
                && err.code === "FORBIDDEN"
                && err.retryable === false
                && /requires an active ToolsSandbox dispatcher/i.test(err.message),
        );
        const psHandler = createManagedBuiltInOverrideHandler("powershell");
        await assert.rejects(
            () => psHandler(),
            (err) => err instanceof ToolsSandboxError
                && err.code === "FORBIDDEN"
                && err.retryable === false
                && /powershell/i.test(err.message),
        );
    });

    it("F1 (TLA+): Windows new-file commit refuses EOPNOTSUPP/ENOTSUP/ENOSYS from linkSync without falling back to renameSync and unlinks temp file", { skip: linuxOnlyManagedFileCommit }, async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ps-win-f1-"));
        const origLinkSync = fs.linkSync;
        try {
            const rootDir = path.join(tmp, "work");
            fs.mkdirSync(rootDir, { recursive: true });
            for (const errCode of ["EOPNOTSUPP", "ENOTSUP", "ENOSYS"]) {
                const sub = path.join(rootDir, errCode.toLowerCase());
                fs.mkdirSync(sub, { recursive: true });
                const dest = path.join(sub, "out.txt");
                fs.linkSync = () => {
                    const err = new Error(`simulated ${errCode}`);
                    err.code = errCode;
                    throw err;
                };
                const res = await writeManagedFileAtomicNoFollow(
                    { rootPath: rootDir, mountRoot: null, folderName: "work", logicalPath: dest, parts: [errCode.toLowerCase(), "out.txt"] },
                    Buffer.from("should-not-commit", "utf8"),
                    undefined,
                    { windowsCaseCheck: true },
                );
                assert.ok(res.error, `${errCode}: write must be refused rather than falling back to renameSync`);
                assert.equal(res.writeCommitted, false, `${errCode}: writeCommitted must be false`);
                assert.equal(fs.existsSync(dest), false, `${errCode}: destination must not be created via renameSync fallback`);
                const leftovers = fs.readdirSync(sub).filter((f) => f.includes(".ps-") && f.endsWith(".tmp"));
                assert.deepEqual(leftovers, [], `${errCode}: temp file must be unlinked`);
            }
        } finally {
            fs.linkSync = origLinkSync;
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("F2 (TLA+): Windows new-file linkSync EEXIST treats same (dev, ino) as committed and unlinks temp name, while refusing different (dev, ino)", { skip: linuxOnlyManagedFileCommit }, async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ps-win-f2-"));
        const origLinkSync = fs.linkSync;
        try {
            const rootDir = path.join(tmp, "work");
            const sameDir = path.join(rootDir, "same-inode");
            const diffDir = path.join(rootDir, "diff-inode");
            fs.mkdirSync(sameDir, { recursive: true });
            fs.mkdirSync(diffDir, { recursive: true });

            // Case A: NFS-like retry where our link succeeded on server, then client sees EEXIST
            const sameDest = path.join(sameDir, "out.txt");
            fs.linkSync = (src, dst) => {
                origLinkSync(src, dst);
                const err = new Error("simulated NFS retry EEXIST after our link succeeded");
                err.code = "EEXIST";
                throw err;
            };
            const resSame = await writeManagedFileAtomicNoFollow(
                { rootPath: rootDir, mountRoot: null, folderName: "work", logicalPath: sameDest, parts: ["same-inode", "out.txt"] },
                Buffer.from("our-committed-bytes", "utf8"),
                undefined,
                { windowsCaseCheck: true },
            );
            assert.equal(resSame.error, undefined, `same (dev, ino) EEXIST must be treated as committed, got: ${resSame.error}`);
            assert.equal(fs.readFileSync(sameDest, "utf8"), "our-committed-bytes");
            const sameLeftovers = fs.readdirSync(sameDir).filter((f) => f.includes(".ps-") && f.endsWith(".tmp"));
            assert.deepEqual(sameLeftovers, [], "temp name must be unlinked after same-inode EEXIST recovery");

            // Case B: Another writer created a DIFFERENT inode at dest before our linkSync -> refuse as before
            const diffDest = path.join(diffDir, "out.txt");
            fs.linkSync = origLinkSync;
            const resDiff = await writeManagedFileAtomicNoFollow(
                { rootPath: rootDir, mountRoot: null, folderName: "work", logicalPath: diffDest, parts: ["diff-inode", "out.txt"] },
                Buffer.from("our-rejected-bytes", "utf8"),
                async () => {
                    fs.writeFileSync(diffDest, "other-writer-bytes", "utf8");
                },
                { windowsCaseCheck: true },
            );
            assert.equal(resDiff.code, "PATH_OUTSIDE_WORKDIR");
            assert.equal(resDiff.writeCommitted, false);
            assert.equal(fs.readFileSync(diffDest, "utf8"), "other-writer-bytes");
            const diffLeftovers = fs.readdirSync(diffDir).filter((f) => f.includes(".ps-") && f.endsWith(".tmp"));
            assert.deepEqual(diffLeftovers, [], "temp file must be unlinked on different-inode EEXIST refusal");
        } finally {
            fs.linkSync = origLinkSync;
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("F8 (TLA+): Windows new-file EEXIST with a failing lstat of the destination never reports writeCommitted false while our link is in place", { skip: linuxOnlyManagedFileCommit }, async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ps-win-f8-"));
        const origLinkSync = fs.linkSync;
        const origLstatSync = fs.lstatSync;
        try {
            const rootDir = path.join(tmp, "work");
            const eioDir = path.join(rootDir, "eio");
            const enoentDir = path.join(rootDir, "enoent");
            fs.mkdirSync(eioDir, { recursive: true });
            fs.mkdirSync(enoentDir, { recursive: true });

            // Case A: linkSync succeeds then throws replayed EEXIST; subsequent lstatSync(dest) throws EIO.
            // Must NOT return writeCommitted: false (the outcome is unknown, so the caller keeps its lock).
            const eioDest = path.join(eioDir, "out.txt");
            let linked = false;
            fs.linkSync = (src, dst) => {
                origLinkSync(src, dst);
                linked = true;
                const e = new Error("simulated replayed EEXIST");
                e.code = "EEXIST";
                throw e;
            };
            fs.lstatSync = (p, ...rest) => {
                if (linked && String(p).endsWith("/out.txt")) {
                    const e = new Error("simulated NFS EIO after EEXIST");
                    e.code = "EIO";
                    throw e;
                }
                return origLstatSync.call(fs, p, ...rest);
            };
            const resEio = await writeManagedFileAtomicNoFollow(
                { rootPath: rootDir, mountRoot: null, folderName: "work", logicalPath: eioDest, parts: ["eio", "out.txt"] },
                Buffer.from("worker-bytes", "utf8"),
                undefined,
                { windowsCaseCheck: true },
            );
            assert.equal(fs.readFileSync(eioDest, "utf8"), "worker-bytes", "our link actually committed on disk");
            assert.notEqual(resEio.writeCommitted, false, `lstat EIO after EEXIST must not report writeCommitted: false (got ${JSON.stringify(resEio)})`);
            assert.equal(resEio.code, "ARTIFACT_READ_FAILED");
            const eioLeftovers = fs.readdirSync(eioDir).filter((f) => f.includes(".ps-") && f.endsWith(".tmp"));
            assert.deepEqual(eioLeftovers, [], "temp file must still be unlinked on unknown-outcome error");

            // Case B: linkSync throws EEXIST without linking and lstatSync(dest) throws ENOENT -> refused with writeCommitted: false.
            const enoentDest = path.join(enoentDir, "out.txt");
            let sawEexist = false;
            fs.linkSync = () => {
                sawEexist = true;
                const e = new Error("simulated EEXIST");
                e.code = "EEXIST";
                throw e;
            };
            fs.lstatSync = (p, ...rest) => {
                if (sawEexist && String(p).endsWith("/out.txt")) {
                    const e = new Error("ENOENT");
                    e.code = "ENOENT";
                    throw e;
                }
                return origLstatSync.call(fs, p, ...rest);
            };
            const resEnoent = await writeManagedFileAtomicNoFollow(
                { rootPath: rootDir, mountRoot: null, folderName: "work", logicalPath: enoentDest, parts: ["enoent", "out.txt"] },
                Buffer.from("worker-bytes", "utf8"),
                undefined,
                { windowsCaseCheck: true },
            );
            assert.equal(resEnoent.code, "PATH_OUTSIDE_WORKDIR");
            assert.equal(resEnoent.writeCommitted, false);
        } finally {
            fs.linkSync = origLinkSync;
            fs.lstatSync = origLstatSync;
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("F1-W3 (TLA+): Windows new-file EOPNOTSUPP/ENOTSUP/ENOSYS preserves a concurrent file created during beforeCommit", { skip: linuxOnlyManagedFileCommit }, async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ps-win-f1-w3-"));
        const origLinkSync = fs.linkSync;
        try {
            const rootDir = path.join(tmp, "work");
            const sub = path.join(rootDir, "w3");
            fs.mkdirSync(sub, { recursive: true });
            const dest = path.join(sub, "out.txt");
            fs.linkSync = () => {
                const err = new Error("simulated EOPNOTSUPP");
                err.code = "EOPNOTSUPP";
                throw err;
            };
            const res = await writeManagedFileAtomicNoFollow(
                { rootPath: rootDir, mountRoot: null, folderName: "work", logicalPath: dest, parts: ["w3", "out.txt"] },
                Buffer.from("worker-would-overwrite", "utf8"),
                async () => {
                    fs.writeFileSync(dest, "appeared-mid-flight", "utf8");
                },
                { windowsCaseCheck: true },
            );
            assert.equal(res.code, "ARTIFACT_READ_FAILED");
            assert.equal(res.writeCommitted, false);
            assert.equal(fs.readFileSync(dest, "utf8"), "appeared-mid-flight", "concurrently created file must survive untouched");
        } finally {
            fs.linkSync = origLinkSync;
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("P1 (Linux parity): writeManagedFileAtomicNoFollow skips fstatSync on the Linux path (windowsCaseCheck=false)", { skip: linuxOnlyManagedFileCommit }, async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ps-win-p1-"));
        const origFstatSync = fs.fstatSync;
        try {
            const rootDir = path.join(tmp, "work");
            const sub = path.join(rootDir, "linux");
            fs.mkdirSync(sub, { recursive: true });
            const dest = path.join(sub, "out.txt");
            let fstatCalls = 0;
            fs.fstatSync = () => {
                fstatCalls += 1;
                const err = new Error("simulated fstatSync failure on Linux path");
                err.code = "EIO";
                throw err;
            };
            const res = await writeManagedFileAtomicNoFollow(
                { rootPath: rootDir, mountRoot: null, folderName: "work", logicalPath: dest, parts: ["linux", "out.txt"] },
                Buffer.from("linux-parity-bytes", "utf8"),
                undefined,
                { windowsCaseCheck: false },
            );
            assert.equal(res.error, undefined, `Linux write must succeed without calling fstatSync on temp fd (got ${JSON.stringify(res)})`);
            assert.equal(fstatCalls, 0, "Linux path must not call fstatSync");
            assert.equal(fs.readFileSync(dest, "utf8"), "linux-parity-bytes");
        } finally {
            fs.fstatSync = origFstatSync;
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("F9 (TLA+): a case-ambiguous new file is kept and reported written; no rollback unlink or identity read runs (r4)", { skip: linuxOnlyManagedFileCommit }, async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ps-win-f9-"));
        const origUnlinkSync = fs.unlinkSync;
        const origLstatSync = fs.lstatSync;
        try {
            const rootDir = path.join(tmp, "work");
            const unlinkErrDir = path.join(rootDir, "unlink-err");
            const lstatErrDir = path.join(rootDir, "lstat-err");
            fs.mkdirSync(unlinkErrDir, { recursive: true });
            fs.mkdirSync(lstatErrDir, { recursive: true });

            // Case A (F9, r4): a post-commit case variant no longer triggers a rollback unlink (r4 removed it:
            // an unlink by name can delete another writer's replacement). The failing unlink stub is never
            // reached; our file stays and the save reports writeCommitted: true, case-ambiguous.
            const dest = path.join(unlinkErrDir, "out.txt");
            fs.unlinkSync = (p) => {
                if (String(p).endsWith("/out.txt")) {
                    origUnlinkSync.call(fs, p);
                    const e = new Error("simulated replayed rollback unlink ENOENT");
                    e.code = "ENOENT";
                    throw e;
                }
                return origUnlinkSync.call(fs, p);
            };
            const res = await writeManagedFileAtomicNoFollow(
                { rootPath: rootDir, mountRoot: null, folderName: "work", logicalPath: dest, parts: ["unlink-err", "out.txt"] },
                Buffer.from("worker-bytes", "utf8"),
                undefined,
                {
                    windowsCaseCheck: true,
                    afterRename: () => {
                        fs.writeFileSync(path.join(unlinkErrDir, "OUT.txt"), "case-variant", "utf8");
                    },
                },
            );
            assert.equal(fs.readFileSync(dest, "utf8"), "worker-bytes", "r4: our file stays (no rollback unlink)");
            assert.equal(res.writeCommitted, true, `r4: a kept file is reported written (got ${JSON.stringify(res)})`);
            assert.equal(res.code, "PATH_OUTSIDE_WORKDIR");

            // Case B: an identity-read error stub (r4: no identity read runs any more) leaves our file in place -> writeCommitted: true.
            fs.unlinkSync = origUnlinkSync;
            const dest2 = path.join(lstatErrDir, "out.txt");
            let afterRenameRan = false;
            const origOpenSync = fs.openSync;
            fs.openSync = (p, ...rest) => {
                if (afterRenameRan && String(p).endsWith("/out.txt")) {
                    const e = new Error("simulated rollback freshEntryIdentity EIO");
                    e.code = "EIO";
                    throw e;
                }
                return origOpenSync.call(fs, p, ...rest);
            };
            try {
                const res2 = await writeManagedFileAtomicNoFollow(
                    { rootPath: rootDir, mountRoot: null, folderName: "work", logicalPath: dest2, parts: ["lstat-err", "out.txt"] },
                    Buffer.from("worker-still-here", "utf8"),
                    undefined,
                    {
                        windowsCaseCheck: true,
                        afterRename: () => {
                            afterRenameRan = true;
                            fs.writeFileSync(path.join(lstatErrDir, "OUT.txt"), "case-variant", "utf8");
                        },
                    },
                );
                assert.equal(fs.readFileSync(dest2, "utf8"), "worker-still-here");
                assert.equal(res2.code, "PATH_OUTSIDE_WORKDIR");
                assert.equal(res2.writeCommitted, true);
            } finally {
                fs.openSync = origOpenSync;
            }
        } finally {
            fs.unlinkSync = origUnlinkSync;
            fs.lstatSync = origLstatSync;
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("Windows profile with agentInstructions includes both the Windows PowerShell 7 tool hint and operator notes in the system message", async () => {
        const noteText = "Windows trial profile: disposable workspace only; no outbound internet.";

        // 1. Direct helper check with both profileAgentInstructions and { sandboxOs: "windows" }
        const directMsg = withManagedBuiltInToolHint(
            { mode: "append", content: "Session base" },
            ["powershell", "view", "edit", "grep"],
            noteText,
            { sandboxOs: "windows" },
        );
        assert.match(directMsg.content, /PowerShell 7/);
        assert.match(directMsg.content, /exit \$LASTEXITCODE/);
        assert.match(
            directMsg.content,
            /Sandbox notes from the operator for this sandbox profile:\nWindows trial profile: disposable workspace only; no outbound internet\./,
        );

        // 2. End-to-end SessionManager systemMessage check for a Windows Dedicated profile with agentInstructions
        const provider = {
            id: "win-notes-prov",
            async listProfiles() { return []; },
            async acquire() { throw new Error("unused"); },
            async releaseSession() {}, async stop() {}, async release() {},
        };
        const providers = new ToolsSandboxProviderRegistry();
        providers.register(provider);
        const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();

        const winCaps = {
            sandboxOs: "windows",
            tools: ["powershell", "read_powershell", "stop_powershell", "list_powershell", "view", "edit", "grep"],
            builtInTools: [
                ...WINDOWS_PS_DEFS_V1,
                { name: "view", inputSchema: { type: "object", properties: {} } },
                { name: "edit", inputSchema: { type: "object", properties: {} } },
                { name: "grep", inputSchema: { type: "object", properties: {} } },
            ],
            builtInToolsDigest: computeToolsSandboxBuiltInToolsDigest(WINDOWS_PS_DEFS_V1),
            mcpServers: [],
            supportsScripts: false,
        };
        const pinnedWinSnapshot = buildToolsSandboxProfileSnapshot(
            {
                profileId: "aks-windows",
                revision: "w1",
                displayName: "Windows Trial",
                accessSummary: "isolated Windows container",
                modes: ["dedicated"],
                programs: ["pwsh"],
                supportsBackground: true,
                agentInstructions: noteText,
            },
            winCaps,
        );
        assert.equal(pinnedWinSnapshot.sandboxOs, "windows");
        assert.equal(pinnedWinSnapshot.agentInstructions, noteText);
        assert.ok(pinnedWinSnapshot.builtInFamiliesDigest);

        authority.registerDedicatedSandbox({
            sandboxId: "sb-win-notes",
            ownerId: "dev:carol",
            providerId: "win-notes-prov",
            profileId: "aks-windows",
            profileRevision: "w1",
            profileSnapshot: pinnedWinSnapshot,
            workspaceRef: "ws:win-notes",
            workspaceRevision: "wrev-1",
        });
        authority.bindSession({
            sessionId: "sess-win-notes",
            lifetimeId: "life-win-1",
            kind: "dedicated",
            sandboxId: "sb-win-notes",
        });

        const captured = [];
        const sessionStateDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-win-agent-notes-"));
        const manager = new SessionManager(undefined, null, {}, sessionStateDir);
        manager.setFactStore({
            readFacts: async () => [],
            storeFact: async () => ({ stored: true }),
            deleteFact: async () => ({ deleted: true }),
        });
        manager.setToolsSandboxRuntime({
            providers,
            authority,
            journal,
            writerLeases,
            describeWorkspace: async (_sid, binding) => ({
                workspaceRef: binding.workspaceRef ?? "ws:win-notes",
                revision: "wrev-1",
                folders: [{ name: "work", sourceRef: "src:1", checkoutRef: "chk:1", readOnly: false, required: true }],
                workingDirectory: { folder: "work", relativePath: "" },
            }),
            resolveSessionOpenCapabilities: async () => ({ capabilities: winCaps }),
        });
        manager._getClient = async () => ({});
        manager._listWorkerCliBuiltInNames = async () => ["bash", "view", "edit", "grep"];
        manager._createCopilotSession = async (_client, cfg) => {
            fs.mkdirSync(path.join(sessionStateDir, cfg.sessionId), { recursive: true });
            captured.push(cfg.systemMessage);
            return {
                on: () => () => {},
                destroy: async () => {},
                disconnect: async () => {},
                abort: async () => {},
                rpc: {
                    tools: {
                        getCurrentMetadata: async () => {
                            const defs = Array.isArray(cfg.tools) ? cfg.tools : (cfg.tools?.definitions ?? []);
                            const excluded = new Set(cfg.excludedTools ?? cfg.tools?.excludedTools ?? []);
                            return {
                                tools: defs
                                    .filter((t) => t?.name && !excluded.has(t.name) && !excluded.has(`custom:${t.name}`))
                                    .map((t) => ({ name: t.name, parameters: t.parameters ?? { type: "object", properties: {} } })),
                            };
                        },
                    },
                },
            };
        };

        try {
            await manager.getOrCreate("sess-win-notes", { systemMessage: { mode: "append", content: "Session base" } }, { turnIndex: 0 });
            const sm = captured.at(-1);
            const text = sm?.mode === "customize" ? sm.sections?.custom_instructions?.content : sm?.content;
            assert.match(text, /PowerShell 7/, "Windows system message must carry Windows PowerShell 7 tool hint");
            assert.match(text, /exit \$LASTEXITCODE/, "Windows system message must carry exit-code guidance");
            assert.match(
                text,
                /Sandbox notes from the operator for this sandbox profile:\nWindows trial profile: disposable workspace only; no outbound internet\./,
                "Windows system message must carry profile agentInstructions",
            );
        } finally {
            if (typeof manager.destroyAll === "function") await manager.destroyAll().catch(() => {});
            fs.rmSync(sessionStateDir, { recursive: true, force: true });
        }
    });
});

describe("Writer round 2 (TLA+ ToolsSandboxWriterCommitWindows): rollback reply loss, stale reads, fence window, Linux calls", () => {
    const leafMatch = (rootDir, sub) => ({
        rootPath: rootDir, mountRoot: null, folderName: "work", logicalPath: path.join(rootDir, sub, "out.txt"), parts: [sub, "out.txt"],
    });
    const tempLeftovers = (dir) => fs.readdirSync(dir).filter((f) => f.includes(".ps-") && f.endsWith(".tmp"));

    it("R2-M02 (TLA+ final.find.m02-rollback-unlink-reply-lost, r4): a case-ambiguous new file is never removed, so a lost unlink reply cannot misreport it", { skip: linuxOnlyManagedFileCommit }, async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ps-win-r2-m02-"));
        const origUnlinkSync = fs.unlinkSync;
        try {
            const rootDir = path.join(tmp, "work");
            const dir = path.join(rootDir, "m02");
            fs.mkdirSync(dir, { recursive: true });
            let rollbackUnlinks = 0;
            fs.unlinkSync = (p, ...rest) => {
                if (String(p).endsWith("/out.txt")) {
                    rollbackUnlinks++;
                    origUnlinkSync.call(fs, p, ...rest);
                    const e = new Error("simulated SMB reply lost after the unlink applied");
                    e.code = "EIO";
                    throw e;
                }
                return origUnlinkSync.call(fs, p, ...rest);
            };
            const res = await writeManagedFileAtomicNoFollow(
                leafMatch(rootDir, "m02"),
                Buffer.from("worker-bytes", "utf8"),
                undefined,
                {
                    windowsCaseCheck: true,
                    afterRename: () => { fs.writeFileSync(path.join(dir, "OUT.txt"), "case-variant", "utf8"); },
                },
            );
            // r4: the case rollback no longer unlinks, so the lost-reply path cannot arise.
            assert.equal(rollbackUnlinks, 0, "r4: no rollback unlink of the destination");
            assert.equal(fs.readFileSync(path.join(dir, "out.txt"), "utf8"), "worker-bytes", "r4: our file stays");
            assert.equal(res.writeCommitted, true, `r4: a kept file is reported written (got ${JSON.stringify(res)})`);
            assert.equal(res.code, "PATH_OUTSIDE_WORKDIR");
        } finally {
            fs.unlinkSync = origUnlinkSync;
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("R2-M03a (TLA+ final.find.m03-stale-negative-after-replay): a replayed EEXIST with a stale negative lstat of our own link is confirmed by a fresh read, not refused", { skip: linuxOnlyManagedFileCommit }, async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ps-win-r2-m03a-"));
        const origLinkSync = fs.linkSync;
        const origLstatSync = fs.lstatSync;
        try {
            const rootDir = path.join(tmp, "work");
            const dir = path.join(rootDir, "m03a");
            fs.mkdirSync(dir, { recursive: true });
            let linked = false;
            fs.linkSync = (src, dst) => {
                origLinkSync(src, dst);
                linked = true;
                const e = new Error("simulated replayed EEXIST after our link applied");
                e.code = "EEXIST";
                throw e;
            };
            fs.lstatSync = (p, ...rest) => {
                if (linked && String(p).endsWith("/out.txt")) {
                    const e = new Error("simulated stale negative dentry: ENOENT");
                    e.code = "ENOENT";
                    throw e;
                }
                return origLstatSync.call(fs, p, ...rest);
            };
            const res = await writeManagedFileAtomicNoFollow(
                leafMatch(rootDir, "m03a"), Buffer.from("worker-bytes", "utf8"), undefined, { windowsCaseCheck: true },
            );
            fs.lstatSync = origLstatSync;
            assert.equal(origLstatSync(path.join(dir, "out.txt")).isFile(), true, "our link is in place");
            assert.notEqual(res.writeCommitted, false, `our file is in place, so the save must not be refused (got ${JSON.stringify(res)})`);
            assert.equal(res.error, undefined, "a fresh read finds our own link: the save is written");
            assert.equal(fs.readFileSync(path.join(dir, "out.txt"), "utf8"), "worker-bytes");
            assert.deepEqual(tempLeftovers(dir), []);
        } finally {
            fs.linkSync = origLinkSync;
            fs.lstatSync = origLstatSync;
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("R2-M03b (TLA+ final.find.m03-stale-positive-rollback): the case rollback never removes another writer's file on a stale positive lstat", { skip: linuxOnlyManagedFileCommit }, async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ps-win-r2-m03b-"));
        const origLinkSync = fs.linkSync;
        const origLstatSync = fs.lstatSync;
        try {
            const rootDir = path.join(tmp, "work");
            const dir = path.join(rootDir, "m03b");
            const dest = path.join(dir, "out.txt");
            fs.mkdirSync(dir, { recursive: true });
            let ourStat = null;
            fs.linkSync = (src, dst) => {
                origLinkSync(src, dst);
                ourStat = origLstatSync(dst);
            };
            let replaced = false;
            fs.lstatSync = (p, ...rest) => {
                if (replaced && String(p).endsWith("/out.txt")) return ourStat; // stale cached attributes of our file
                return origLstatSync.call(fs, p, ...rest);
            };
            const res = await writeManagedFileAtomicNoFollow(
                leafMatch(rootDir, "m03b"),
                Buffer.from("worker-bytes", "utf8"),
                undefined,
                {
                    windowsCaseCheck: true,
                    afterRename: () => {
                        const other = path.join(dir, ".other-writer.tmp");
                        fs.writeFileSync(other, "other-writer-bytes", "utf8");
                        fs.renameSync(other, dest); // new inode replaces ours
                        fs.writeFileSync(path.join(dir, "OUT.txt"), "case-variant", "utf8");
                        replaced = true;
                    },
                },
            );
            fs.lstatSync = origLstatSync;
            assert.equal(fs.existsSync(dest), true, `the other writer's file must survive (got ${JSON.stringify(res)})`);
            assert.equal(fs.readFileSync(dest, "utf8"), "other-writer-bytes");
            assert.equal(res.code, "PATH_OUTSIDE_WORKDIR");
            assert.equal(res.writeCommitted, true);
        } finally {
            fs.linkSync = origLinkSync;
            fs.lstatSync = origLstatSync;
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("R2-M03c (TLA+ final.find.m03-fence-window): on Windows no destination lstat runs between the lease fence and the commit call", { skip: linuxOnlyManagedFileCommit }, async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ps-win-r2-m03c-"));
        const origLinkSync = fs.linkSync;
        const origLstatSync = fs.lstatSync;
        try {
            const rootDir = path.join(tmp, "work");
            const dir = path.join(rootDir, "m03c");
            fs.mkdirSync(dir, { recursive: true });
            const calls = [];
            fs.lstatSync = (p, ...rest) => {
                if (String(p).endsWith("/out.txt")) calls.push("lstat");
                return origLstatSync.call(fs, p, ...rest);
            };
            fs.linkSync = (src, dst) => {
                calls.push("link");
                return origLinkSync(src, dst);
            };
            const res = await writeManagedFileAtomicNoFollow(
                leafMatch(rootDir, "m03c"),
                Buffer.from("worker-bytes", "utf8"),
                async () => { calls.push("fence"); },
                { windowsCaseCheck: true },
            );
            assert.equal(res.error, undefined, `save must succeed (got ${JSON.stringify(res)})`);
            const fenceAt = calls.indexOf("fence");
            assert.ok(fenceAt >= 0, "the fence ran");
            assert.deepEqual(calls.slice(fenceAt), ["fence", "link"], `the commit call must directly follow the fence (calls: ${calls.join(",")})`);
        } finally {
            fs.linkSync = origLinkSync;
            fs.lstatSync = origLstatSync;
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("R2-M04 (TLA+ final.find.m04-linux-fstat): on Linux a failing fstat of the temp file cannot stop the commit (cc094c7 made no such call)", { skip: linuxOnlyManagedFileCommit }, async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ps-linux-r2-m04-"));
        const origOpenSync = fs.openSync;
        const origFstatSync = fs.fstatSync;
        try {
            const rootDir = path.join(tmp, "work");
            const dir = path.join(rootDir, "m04");
            fs.mkdirSync(dir, { recursive: true });
            const tmpFds = new Set();
            fs.openSync = (p, ...rest) => {
                const fd = origOpenSync.call(fs, p, ...rest);
                if (/\.ps-[^/]*\.tmp$/.test(String(p))) tmpFds.add(fd);
                return fd;
            };
            let injected = 0;
            fs.fstatSync = (fd, ...rest) => {
                if (tmpFds.has(fd)) {
                    injected++;
                    const e = new Error("simulated identity-read failure on the temp file");
                    e.code = "EIO";
                    throw e;
                }
                return origFstatSync.call(fs, fd, ...rest);
            };
            const res = await writeManagedFileAtomicNoFollow(
                leafMatch(rootDir, "m04"), Buffer.from("linux-bytes", "utf8"), undefined, { windowsCaseCheck: false },
            );
            assert.equal(injected, 0, "Linux must not read the temp file identity");
            assert.equal(res.error, undefined, `Linux still renames (got ${JSON.stringify(res)})`);
            assert.equal(fs.readFileSync(path.join(dir, "out.txt"), "utf8"), "linux-bytes");
            assert.deepEqual(tempLeftovers(dir), []);
        } finally {
            fs.openSync = origOpenSync;
            fs.fstatSync = origFstatSync;
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });
});

describe("Writer round 3 (TLA+ ToolsSandboxWriterCommitWindows): exact 64-bit file identity, Linux calls of cc094c7", () => {
    const TWO53 = 9007199254740992n; // 2^53: Number(2^53 + 1) === Number(2^53)
    const tempLeftovers = (dir) => fs.readdirSync(dir).filter((f) => f.includes(".ps-") && f.endsWith(".tmp"));
    // Override dev/ino on a real Stats result: bigint when { bigint: true } was asked, else a JS number
    // (which loses precision at and above 2^53, as Node's own number Stats do).
    const withIdentity = (st, opts, ino) => {
        const big = opts?.bigint === true;
        st.dev = big ? 77n : 77;
        st.ino = big ? ino : Number(ino);
        return st;
    };

    it("R3-ID1 (TLA+ W1 exact identity): a real EEXIST on another writer's file whose fileid differs only above 2^53 is never taken as our own link", { skip: linuxOnlyManagedFileCommit }, async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ps-win-r3-id1-"));
        const origOpenSync = fs.openSync;
        const origFstatSync = fs.fstatSync;
        const origLstatSync = fs.lstatSync;
        try {
            const rootDir = path.join(tmp, "work");
            const dir = path.join(rootDir, "id1");
            const dest = path.join(dir, "out.txt");
            fs.mkdirSync(dir, { recursive: true });
            const tmpFds = new Set();
            const destFds = new Set();
            let fenced = false;
            fs.openSync = (p, ...rest) => {
                const fd = origOpenSync.call(fs, p, ...rest);
                // File descriptors are reused after close: keep each set to the latest open.
                tmpFds.delete(fd);
                destFds.delete(fd);
                if (/\.ps-[^/]*\.tmp$/.test(String(p))) tmpFds.add(fd);
                else if (fenced && String(p).endsWith("/out.txt")) destFds.add(fd);
                return fd;
            };
            fs.fstatSync = (fd, opts) => {
                const st = origFstatSync.call(fs, fd, opts);
                if (tmpFds.has(fd)) return withIdentity(st, opts, TWO53);
                if (destFds.has(fd)) return withIdentity(st, opts, TWO53 + 1n);
                return st;
            };
            fs.lstatSync = (p, opts) => {
                const st = origLstatSync.call(fs, p, opts);
                if (fenced && String(p).endsWith("/out.txt")) return withIdentity(st, opts, TWO53 + 1n);
                return st;
            };
            const res = await writeManagedFileAtomicNoFollow(
                { rootPath: rootDir, mountRoot: null, folderName: "work", logicalPath: dest, parts: ["id1", "out.txt"] },
                Buffer.from("worker-bytes", "utf8"),
                async () => {
                    fs.writeFileSync(dest, "other-writer-bytes", "utf8"); // real EEXIST at link
                    fenced = true;
                },
                { windowsCaseCheck: true },
            );
            assert.equal(fs.readFileSync(dest, "utf8"), "other-writer-bytes");
            assert.notEqual(res.error, undefined, `another writer's file must not be reported as our write (got ${JSON.stringify(res)})`);
            assert.equal(res.code, "PATH_OUTSIDE_WORKDIR");
            assert.equal(res.writeCommitted, false);
            assert.deepEqual(tempLeftovers(dir), []);
        } finally {
            fs.openSync = origOpenSync;
            fs.fstatSync = origFstatSync;
            fs.lstatSync = origLstatSync;
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("R3-ID2 (TLA+ W5 exact identity): the P17 directory rollback never removes another writer's directory whose fileid differs only above 2^53", { skip: linuxOnlyManagedFileCommit }, async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ps-win-r3-id2-"));
        const origOpenSync = fs.openSync;
        const origFstatSync = fs.fstatSync;
        const origLstatSync = fs.lstatSync;
        try {
            const rootDir = path.join(tmp, "work");
            const dir = path.join(rootDir, "id2");
            fs.mkdirSync(dir, { recursive: true });
            const subFds = new Set();
            let replaced = false;
            fs.openSync = (p, ...rest) => {
                const fd = origOpenSync.call(fs, p, ...rest);
                if (String(p).endsWith("/sub")) subFds.add(fd);
                return fd;
            };
            fs.fstatSync = (fd, opts) => {
                const st = origFstatSync.call(fs, fd, opts);
                return subFds.has(fd) ? withIdentity(st, opts, TWO53) : st;
            };
            fs.lstatSync = (p, opts) => {
                const st = origLstatSync.call(fs, p, opts);
                return replaced && String(p).endsWith("/sub") ? withIdentity(st, opts, TWO53 + 1n) : st;
            };
            const res = await writeManagedFileAtomicNoFollow(
                { rootPath: rootDir, mountRoot: null, folderName: "work", logicalPath: path.join(dir, "sub", "out.txt"), parts: ["id2", "sub", "out.txt"] },
                Buffer.from("payload", "utf8"),
                undefined,
                {
                    windowsCaseCheck: true,
                    afterMkdir: (seg) => {
                        if (seg !== "sub") return;
                        fs.rmdirSync(path.join(dir, "sub"));
                        fs.mkdirSync(path.join(dir, "sub")); // another writer's empty directory
                        fs.mkdirSync(path.join(dir, "SUB"));
                        replaced = true;
                    },
                },
            );
            assert.equal(res.code, "PATH_OUTSIDE_WORKDIR");
            assert.equal(fs.existsSync(path.join(dir, "sub")), true, "another writer's directory must survive");
            assert.equal(fs.existsSync(path.join(dir, "SUB")), true);
        } finally {
            fs.openSync = origOpenSync;
            fs.fstatSync = origFstatSync;
            fs.lstatSync = origLstatSync;
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("R4-NR1 (TLA+ wit.replaced-after-rollback-open): a case-ambiguous new file is never rolled back by name, so another writer's replacement survives", { skip: linuxOnlyManagedFileCommit }, async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ps-win-r4-nr1-"));
        const origOpenSync = fs.openSync;
        const origUnlinkSync = fs.unlinkSync;
        try {
            const rootDir = path.join(tmp, "work");
            const dir = path.join(rootDir, "nr1");
            const dest = path.join(dir, "out.txt");
            fs.mkdirSync(dir, { recursive: true });
            let variantAdded = false;
            let replacedByB = false;
            const replaceWithB = () => {
                const other = path.join(dir, ".writer-b.tmp");
                fs.writeFileSync(other, "writer-b-only-copy", "utf8");
                fs.renameSync(other, dest); // writer B atomically replaces the name with its only copy
                replacedByB = true;
            };
            // Writer B acts right after any open of the destination that follows the case variant,
            // i.e. between a fresh identity read's open and a later unlink by name.
            fs.openSync = (p, ...rest) => {
                const fd = origOpenSync.call(fs, p, ...rest);
                if (variantAdded && !replacedByB && String(p).endsWith("/out.txt")) replaceWithB();
                return fd;
            };
            const destUnlinks = [];
            fs.unlinkSync = (p, ...rest) => {
                if (String(p).endsWith("/out.txt")) destUnlinks.push(String(p));
                return origUnlinkSync.call(fs, p, ...rest);
            };
            const res = await writeManagedFileAtomicNoFollow(
                { rootPath: rootDir, mountRoot: null, folderName: "work", logicalPath: dest, parts: ["nr1", "out.txt"] },
                Buffer.from("writer-a-bytes", "utf8"),
                undefined,
                {
                    windowsCaseCheck: true,
                    afterRename: () => {
                        fs.writeFileSync(path.join(dir, "OUT.txt"), "case-variant", "utf8");
                        variantAdded = true;
                    },
                },
            );
            fs.openSync = origOpenSync;
            fs.unlinkSync = origUnlinkSync;
            if (!replacedByB) replaceWithB(); // the code never opened the name again; B replaces it now
            assert.deepEqual(destUnlinks, [], "the destination must never be unlinked by name");
            assert.equal(fs.readFileSync(dest, "utf8"), "writer-b-only-copy", "writer B's only copy must survive");
            assert.equal(res.code, "PATH_OUTSIDE_WORKDIR");
            assert.equal(res.writeCommitted, true, `our write reached the name; it is reported as written (got ${JSON.stringify(res)})`);
            assert.match(String(res.error), /File was written, but the name is case-ambiguous/);
        } finally {
            fs.openSync = origOpenSync;
            fs.unlinkSync = origUnlinkSync;
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("R3-L1 (TLA+ Inv_L1_LinuxCallsAsCc094c7): a Linux save makes exactly the leaf calls of cc094c7", { skip: linuxOnlyManagedFileCommit }, async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ps-linux-r3-l1-"));
        const names = ["openSync", "writeFileSync", "fsyncSync", "fstatSync", "closeSync", "lstatSync", "linkSync", "renameSync", "unlinkSync"];
        const orig = Object.fromEntries(names.map((n) => [n, fs[n]]));
        try {
            const rootDir = path.join(tmp, "work");
            const dir = path.join(rootDir, "l1");
            fs.mkdirSync(dir, { recursive: true });
            const calls = [];
            const tmpFds = new Set();
            const isLeaf = (p) => /\/out\.txt$/.test(String(p)) || /\.ps-[^/]*\.tmp$/.test(String(p));
            fs.openSync = (p, ...rest) => {
                const fd = orig.openSync.call(fs, p, ...rest);
                if (/\.ps-[^/]*\.tmp$/.test(String(p))) { tmpFds.add(fd); calls.push("open"); }
                return fd;
            };
            for (const n of ["writeFileSync", "fsyncSync", "fstatSync", "closeSync"]) {
                fs[n] = (fd, ...rest) => {
                    if (tmpFds.has(fd)) calls.push(n.replace("Sync", ""));
                    return orig[n].call(fs, fd, ...rest);
                };
            }
            for (const n of ["lstatSync", "linkSync", "renameSync", "unlinkSync"]) {
                fs[n] = (p, ...rest) => {
                    if (isLeaf(p)) calls.push(n.replace("Sync", ""));
                    return orig[n].call(fs, p, ...rest);
                };
            }
            const res = await writeManagedFileAtomicNoFollow(
                { rootPath: rootDir, mountRoot: null, folderName: "work", logicalPath: path.join(dir, "out.txt"), parts: ["l1", "out.txt"] },
                Buffer.from("linux-bytes", "utf8"),
                async () => { calls.push("fence"); },
                { windowsCaseCheck: false },
            );
            for (const n of names) fs[n] = orig[n];
            assert.equal(res.error, undefined);
            assert.deepEqual(calls, ["lstat", "open", "writeFile", "fsync", "close", "lstat", "fence", "rename"]);
            assert.equal(fs.readFileSync(path.join(dir, "out.txt"), "utf8"), "linux-bytes");
        } finally {
            for (const n of names) fs[n] = orig[n];
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });
});
