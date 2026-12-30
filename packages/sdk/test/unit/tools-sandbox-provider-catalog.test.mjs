/**
 * Focused RED/GREEN unit tests for provider-owned built-in tool discovery
 * (the accepted catalog decisions).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import * as sdk from "../../dist/index.js";
const {
    ToolsSandboxDispatcher,
    ToolsSandboxError,
    ToolsSandboxProviderError,
    ToolsSandboxProviderRegistry,
    buildToolsSandboxCatalogRef,
    buildToolsSandboxRoutingTable,
    buildToolsSandboxProfileSnapshot,
    checkToolsSandboxSameRevisionCompatibility,
    checkToolsSandboxProfileRepinCompatibility,
    verifyToolsSandboxProfileRepin,
    computeToolsSandboxBuiltInToolsDigest,
    computeToolsSandboxCatalogDigest,
    filterManagedCustomAgents,
    prepareManagedToolsForSdkVersion,
    resolveNativeTaskSandboxAccess,
    DEFAULT_TOOLS_SANDBOX_MAX_BUILTIN_DESCRIPTOR_BYTES,
} = sdk;
import { createInMemoryToolsSandboxStores } from "../../dist/testing/index.js";
const selectToolsSandboxToolFamily = (...args) => {
    assert.equal(typeof sdk.selectToolsSandboxToolFamily, "function", "selectToolsSandboxToolFamily must be exported");
    return sdk.selectToolsSandboxToolFamily(...args);
};
import { resolveToolsSandboxSessionOpenCapabilities } from "../../dist/worker.js";

const LINUX_BINDING = {
    kind: "dedicated",
    sandboxId: "sbx-lin-cat",
    allocationId: "alloc-lin-cat",
    providerId: "prov-cat",
    profileId: "lin-std",
    profileRevision: "r1",
    ownerId: "entra:user1",
    lifetime: "dedicated",
    membershipState: "active",
};

const WINDOWS_BINDING = {
    ...LINUX_BINDING,
    sandboxId: "sbx-win-cat",
    allocationId: "alloc-win-cat",
    profileId: "win-std",
};

const VIEW_DESC = {
    name: "view",
    description: "Read a file.",
    inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
};

const BASH_DESC = {
    name: "bash",
    description: "Run bash command.",
    inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
};

const SYMBOL_INDEX_DESC = {
    name: "symbol_index",
    description: "Query project symbol index inside the sandbox.",
    inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
};

const EDIT_DESC = {
    name: "edit",
    description: "Edit a file.",
    inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
};

const APPLY_PATCH_DESC = {
    name: "apply_patch",
    description: "Apply a patch.",
    inputSchema: { type: "object", properties: { patch: { type: "string" } }, required: ["patch"] },
};

const RG_DESC = {
    name: "rg",
    description: "Ripgrep search.",
    inputSchema: { type: "object", properties: { pattern: { type: "string" } }, required: ["pattern"] },
};

const POWERSHELL_DESC = {
    name: "powershell",
    description: "Run PowerShell 7 command.",
    inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
};

describe("Provider-owned built-in tool discovery (unit contract)", () => {
    it("admits unfamiliar provider built-in tools on Linux and defaults them to managed_write even when marked read", () => {
        const table = buildToolsSandboxRoutingTable({
            binding: LINUX_BINDING,
            workerBuiltInNames: ["view", "bash", "edit", "create", "grep"],
            registeredTools: [],
            systemToolNames: ["wait", "store_fact"],
            mcpServers: {},
            grants: { allowedTools: null },
            executorCapabilities: {
                tools: ["view", "bash", "symbol_index"],
                builtInTools: [
                    VIEW_DESC,
                    BASH_DESC,
                    { ...SYMBOL_INDEX_DESC, executionClass: "read" },
                ],
                builtInToolsDigest: "a".repeat(64),
                sandboxOs: "linux",
            },
        });

        assert.deepEqual(table.routeFor("view"), { route: "managed_read", executionClass: "read" });
        assert.deepEqual(table.routeFor("bash"), { route: "managed_write", executionClass: "write" });
        // New unfamiliar name ALWAYS defaults to write (takes checkout writer lease) even if provider marked it read.
        assert.deepEqual(table.routeFor("symbol_index"), { route: "managed_write", executionClass: "write" });
        // Worker built-ins NOT offered by provider (`edit`, `create`, `grep`) stay refused and excluded.
        assert.equal(table.routeFor("edit").route, "refuse");
        assert.equal(table.routeFor("create").route, "refuse");
        assert.equal(table.routeFor("grep").route, "refuse");
        assert.equal(table.excludedBuiltInTools.includes("edit"), true);
        assert.deepEqual(table.admittedManagedBuiltIns.map((t) => t.name).sort(), ["bash", "symbol_index", "view"]);

        // SDK v2 sets idempotent only on managed_read, NOT on unfamiliar managed_write tool.
        const rawTools = table.admittedManagedBuiltIns.map((d) => ({
            name: d.name,
            description: d.description ?? "",
            parameters: d.inputSchema,
            handler: async () => "ok",
        }));
        const v2 = prepareManagedToolsForSdkVersion(rawTools, "v2", table);
        assert.equal(v2.find((t) => t.name === "view")?.idempotent, true);
        assert.equal(v2.find((t) => t.name === "symbol_index")?.idempotent, undefined);
        assert.equal(v2.find((t) => t.name === "symbol_index")?.overridesBuiltInTool, true);
    });

    it("tightens a verified read-only tool to managed_write when provider marks executionClass='write' and reflects executionClass in fingerprint", () => {
        const readTable = buildToolsSandboxRoutingTable({
            binding: LINUX_BINDING,
            workerBuiltInNames: ["view"],
            registeredTools: [],
            systemToolNames: ["wait"],
            mcpServers: {},
            grants: { allowedTools: null },
            executorCapabilities: {
                tools: ["view"],
                builtInTools: [{ ...VIEW_DESC, executionClass: "read" }],
                sandboxOs: "linux",
            },
        });
        const writeTable = buildToolsSandboxRoutingTable({
            binding: LINUX_BINDING,
            workerBuiltInNames: ["view"],
            registeredTools: [],
            systemToolNames: ["wait"],
            mcpServers: {},
            grants: { allowedTools: null },
            executorCapabilities: {
                tools: ["view"],
                builtInTools: [{ ...VIEW_DESC, executionClass: "write" }],
                sandboxOs: "linux",
            },
        });
        assert.deepEqual(readTable.routeFor("view"), { route: "managed_read", executionClass: "read" });
        assert.deepEqual(writeTable.routeFor("view"), { route: "managed_write", executionClass: "write" });
        // Wire catalogDigest stays over {name, inputSchema} unchanged; local routing fingerprint tracks executionClass.
        assert.equal(readTable.catalogDigest, writeTable.catalogDigest);
        assert.notEqual(readTable.fingerprint, writeTable.fingerprint);
    });

    it("admits zero built-ins on explicit [] AND on absent builtInTools (never expands from Worker)", () => {
        for (const builtInTools of [[], undefined]) {
            const table = buildToolsSandboxRoutingTable({
                binding: LINUX_BINDING,
                workerBuiltInNames: ["view", "bash", "edit", "grep"],
                registeredTools: [],
                systemToolNames: ["wait"],
                mcpServers: {},
                grants: { allowedTools: null },
                executorCapabilities: {
                    tools: ["view", "bash"],
                    ...(builtInTools !== undefined ? { builtInTools } : {}),
                    sandboxOs: "linux",
                },
            });
            assert.deepEqual(table.admittedManagedBuiltIns, []);
            assert.equal(table.routeFor("view").route, "refuse");
            assert.equal(table.routeFor("bash").route, "refuse");
            assert.equal(table.excludedBuiltInTools.includes("view"), true);
            assert.equal(table.excludedBuiltInTools.includes("bash"), true);
        }
    });

    it("fails closed on malformed descriptors, collisions, caps.tools mismatch, and mixed model families on either OS", () => {
        const call = (caps, extra = {}) => buildToolsSandboxRoutingTable({
            binding: extra.binding ?? LINUX_BINDING,
            workerBuiltInNames: ["view", "bash"],
            registeredTools: extra.registeredTools ?? [],
            systemToolNames: ["wait", "store_fact"],
            mcpServers: {},
            grants: { allowedTools: null },
            executorCapabilities: caps,
        });

        // null / non-array builtInTools
        assert.throws(() => call({ tools: ["view"], builtInTools: null }), (e) => e instanceof ToolsSandboxError && e.code === "INVALID_INPUT");
        // Descriptor name absent from caps.tools
        assert.throws(() => call({ tools: ["view"], builtInTools: [VIEW_DESC, SYMBOL_INDEX_DESC] }), (e) => e instanceof ToolsSandboxError && e.code === "INVALID_INPUT");
        // Duplicate names
        assert.throws(() => call({ tools: ["view"], builtInTools: [VIEW_DESC, VIEW_DESC] }), (e) => e instanceof ToolsSandboxError && e.code === "INVALID_INPUT");
        // System tool collision
        assert.throws(() => call({ tools: ["wait"], builtInTools: [{ name: "wait", inputSchema: { type: "object", properties: {} } }] }), (e) => e instanceof ToolsSandboxError && e.code === "INVALID_INPUT");
        // Protected client builtin collision (`task`, `skill`, `read_agent`)
        for (const protectedName of ["task", "skill", "read_agent", "write_agent", "list_agents"]) {
            assert.throws(
                () => call({ tools: [protectedName], builtInTools: [{ name: protectedName, inputSchema: { type: "object", properties: {} } }] }),
                (e) => e instanceof ToolsSandboxError && e.code === "INVALID_INPUT",
                `${protectedName} must be rejected`,
            );
        }
        // Non-object / missing inputSchema
        assert.throws(() => call({ tools: ["view"], builtInTools: [{ name: "view", inputSchema: null }] }), (e) => e instanceof ToolsSandboxError && e.code === "INVALID_INPUT");
        assert.throws(() => call({ tools: ["view"], builtInTools: [{ name: "view" }] }), (e) => e instanceof ToolsSandboxError && e.code === "INVALID_INPUT");
        // Invalid executionClass
        assert.throws(() => call({ tools: ["view"], builtInTools: [{ ...VIEW_DESC, executionClass: "admin" }] }), (e) => e instanceof ToolsSandboxError && e.code === "INVALID_INPUT");
        // Oversized descriptor (> 16 KiB)
        assert.throws(
            () => call({ tools: ["view"], builtInTools: [{ ...VIEW_DESC, description: "x".repeat(DEFAULT_TOOLS_SANDBOX_MAX_BUILTIN_DESCRIPTOR_BYTES + 64) }] }),
            (e) => e instanceof ToolsSandboxError && e.code === "INVALID_INPUT",
        );
        // Mixed Standard + Codex families rejected on BOTH Linux and Windows
        for (const [os, binding] of [["linux", LINUX_BINDING], ["windows", WINDOWS_BINDING]]) {
            assert.throws(
                () => call({ tools: ["edit", "apply_patch", "rg"], builtInTools: [EDIT_DESC, APPLY_PATCH_DESC, RG_DESC], sandboxOs: os }, { binding }),
                (e) => e instanceof ToolsSandboxError && e.code === "INVALID_INPUT" && /famil/i.test(e.message),
                `mixed families must fail on ${os}`,
            );
        }
    });

    it("selects toolFamily strictly from Worker CLI built-in names without model-suffix heuristics", () => {
        assert.equal(selectToolsSandboxToolFamily(["view", "apply_patch", "rg", "bash"]), "codex");
        assert.equal(selectToolsSandboxToolFamily(["view", "rg", "bash"]), "codex");
        assert.equal(selectToolsSandboxToolFamily(["view", "edit", "create", "grep", "bash"]), "standard");
        assert.equal(selectToolsSandboxToolFamily(["view", "bash"]), "standard");
        // Both marker sets present on Worker -> standard selector only
        assert.equal(selectToolsSandboxToolFamily(["view", "edit", "apply_patch", "rg"]), "standard");
    });

    it("stores provider caps.builtInToolsDigest in snapshot.builtInFamiliesDigest, never derives it from per-family builtInTools, and enforces pinned.tools ceiling + legacy Windows PowerShell compatibility", async () => {
        const profile = {
            profileId: "lin-std",
            revision: "r1",
            label: "Linux",
            accessSummary: "Isolated container",
            modes: ["dedicated"],
            available: true,
            programs: ["bash"],
            supportsBackground: true,
        };
        const digestV1 = "1".repeat(64);
        const digestV2 = "2".repeat(64);

        // Snapshot stores provider-wide builtInFamiliesDigest from caps.builtInToolsDigest (never from builtInTools array)
        const snapWithDigest = buildToolsSandboxProfileSnapshot(profile, {
            tools: ["view", "bash", "symbol_index"],
            builtInTools: [VIEW_DESC],
            builtInToolsDigest: digestV1,
            sandboxOs: "linux",
            supportsScripts: false,
        });
        assert.equal(snapWithDigest.builtInFamiliesDigest, digestV1);
        assert.equal(snapWithDigest.builtInToolsDigest, undefined);

        // Absent caps.builtInToolsDigest -> builtInFamiliesDigest is undefined (never synthesized from builtInTools!)
        const snapNoDigest = buildToolsSandboxProfileSnapshot(profile, {
            tools: ["view"],
            builtInTools: [VIEW_DESC],
            sandboxOs: "linux",
            supportsScripts: false,
        });
        assert.equal(snapNoDigest.builtInFamiliesDigest, undefined);
        assert.equal(snapNoDigest.builtInToolsDigest, undefined);

        // Same-revision check fails if builtInFamiliesDigest drifts
        assert.equal(
            checkToolsSandboxSameRevisionCompatibility({
                pinned: snapWithDigest,
                candidateCaps: { sandboxOs: "linux", builtInToolsDigest: digestV1 },
            }).compatible,
            true,
        );
        assert.equal(
            checkToolsSandboxSameRevisionCompatibility({
                pinned: snapWithDigest,
                candidateCaps: { sandboxOs: "linux", builtInToolsDigest: digestV2 },
            }).compatible,
            false,
        );

        // Legacy Linux snapshot (no builtInFamiliesDigest, has pinned tools ceiling ["bash", "view"]):
        // 1. Same-revision allowed when OS matches; pinned.tools caps new unfamiliar tool `symbol_index`
        //    AND exact-case ceiling rejects case-only variant `View` (old 'view' never grants 'View')!
        const legacyLinuxSnap = {
            revision: "p5",
            accessSummary: "Isolated container",
            modes: ["dedicated"],
            programs: ["bash"],
            supportsBackground: true,
            tools: ["bash", "view"],
            supportsScripts: false,
        };
        const upperViewDesc = { ...VIEW_DESC, name: "View" };
        const cappedTable = buildToolsSandboxRoutingTable({
            binding: { ...LINUX_BINDING, profileRevision: "p5", profileSnapshot: legacyLinuxSnap },
            workerBuiltInNames: ["view", "bash"],
            registeredTools: [],
            systemToolNames: ["wait"],
            mcpServers: {},
            grants: { allowedTools: null },
            executorCapabilities: {
                tools: ["view", "View", "bash", "symbol_index"],
                builtInTools: [VIEW_DESC, upperViewDesc, BASH_DESC, SYMBOL_INDEX_DESC],
                builtInToolsDigest: digestV1,
                sandboxOs: "linux",
            },
        });
        assert.equal(cappedTable.routeFor("view").route, "managed_read");
        assert.equal(cappedTable.routeFor("bash").route, "managed_write");
        assert.equal(cappedTable.routeFor("symbol_index").route, "refuse");
        assert.equal(cappedTable.routeFor("View").route, "refuse", "exact-case ceiling: old 'view' must never grant 'View'");

        // 2. Cross-revision legacy Linux upgrade (p5 -> p6):
        //    - Positive: fully populated legacy Linux pin with identical mode, OS, isolation, programs,
        //      background, scripts, exact-case tools, and valid new 64-hex digest SUCCEEDS!
        const p6Profile = { ...profile, revision: "p6" };
        const crossLegacyOk = checkToolsSandboxProfileRepinCompatibility({
            pinned: legacyLinuxSnap,
            candidate: p6Profile,
            lifetime: "dedicated",
            candidateCaps: {
                tools: ["bash", "view"],
                builtInToolsDigest: digestV1,
                sandboxOs: "linux",
                supportsScripts: false,
            },
        });
        assert.deepEqual(crossLegacyOk, { compatible: true });

        //    - Everything except the walls may change, in both directions
        const p6Caps = { tools: ["bash", "view"], builtInToolsDigest: digestV1, sandboxOs: "linux", supportsScripts: false };
        for (const [change, candidate, candidateCaps] of [
            ["one more tool", p6Profile, { ...p6Caps, tools: ["bash", "view", "symbol_index"] }],
            ["a tool is gone", p6Profile, { ...p6Caps, tools: ["view"] }],
            ["a name with other case", p6Profile, { ...p6Caps, tools: ["bash", "View"] }],
            ["other definitions", p6Profile, { ...p6Caps, builtInToolsDigest: digestV2 }],
            ["other programs", { ...p6Profile, programs: ["bash", "git"] }, p6Caps],
            ["scripts", p6Profile, { ...p6Caps, supportsScripts: true }],
            ["no background", { ...p6Profile, supportsBackground: false }, p6Caps],
        ]) {
            for (const pinned of [legacyLinuxSnap, { ...legacyLinuxSnap, builtInFamiliesDigest: digestV1 }, { ...legacyLinuxSnap, tools: undefined, supportsScripts: undefined }]) {
                assert.deepEqual(checkToolsSandboxProfileRepinCompatibility({ pinned, candidate, lifetime: "dedicated", candidateCaps }), { compatible: true }, change);
            }
        }
        //    - Negative: another wall refuses, and so do tools without a valid digest: a later change could not be seen
        for (const [change, pinned, candidate, candidateCaps] of [
            ["isolation", legacyLinuxSnap, { ...p6Profile, accessSummary: "Broader network" }, p6Caps],
            ["isolation is not recorded", { ...legacyLinuxSnap, accessSummary: undefined }, p6Profile, p6Caps],
            ["mode", legacyLinuxSnap, { ...p6Profile, modes: ["shared"] }, p6Caps],
            ["operating system", legacyLinuxSnap, p6Profile, { ...p6Caps, sandboxOs: "windows" }],
            ["no digest", legacyLinuxSnap, p6Profile, { ...p6Caps, builtInToolsDigest: undefined }],
            ["no digest for the tools of one family", legacyLinuxSnap, p6Profile, { ...p6Caps, tools: [], builtInTools: [VIEW_DESC], builtInToolsDigest: null }],
            ["malformed digest", legacyLinuxSnap, p6Profile, { ...p6Caps, builtInToolsDigest: "not-a-sha256" }],
        ]) {
            assert.equal(checkToolsSandboxProfileRepinCompatibility({ pinned, candidate, lifetime: "dedicated", candidateCaps }).compatible, false, change);
        }

        //    - The walls also stay under the same revision
        const pinned = { ...legacyLinuxSnap, builtInFamiliesDigest: digestV1 };
        const startAgain = (changes, caps = p6Caps) => verifyToolsSandboxProfileRepin({ profileId: profile.profileId, currentRevision: "p5", lifetime: "dedicated",
            pinnedSnapshot: pinned, candidate: { ...profile, revision: "p5", ...changes }, allProfiles: [], candidateCaps: caps, fetchCaps: async () => null });
        assert.equal((await startAgain({ programs: ["bash", "git"] })).snapshot.revision, "p5");
        for (const [changes, caps] of [[{ accessSummary: "Broader network" }], [{ modes: ["shared"] }], [{}, { ...p6Caps, sandboxOs: "windows" }]]) {
            await assert.rejects(() => startAgain(changes, caps),
                (err) => err.code === "PROFILE_UNAVAILABLE" && err.retryable === false && /cannot take over/.test(err.message), JSON.stringify(changes));
        }

        // 2b. Monotone clamp across REPEATED same-revision repins: clamped names NEVER grow back on 2nd repin!
        const r1WidenedCaps = {
            tools: ["bash", "view", "symbol_index"],
            builtInToolsDigest: digestV1,
            sandboxOs: "linux",
            supportsScripts: false,
        };
        const repin1 = await verifyToolsSandboxProfileRepin({
            profileId: "lin-std",
            currentRevision: "p5",
            lifetime: "dedicated",
            pinnedSnapshot: legacyLinuxSnap,
            candidate: { ...profile, revision: "p5" },
            allProfiles: [{ ...profile, revision: "p5" }],
            candidateCaps: r1WidenedCaps,
            fetchCaps: async () => r1WidenedCaps,
        });
        assert.deepEqual(repin1.snapshot.tools, ["bash", "view"]);
        assert.equal(repin1.snapshot.builtInFamiliesDigest, digestV1);
        const repin2 = await verifyToolsSandboxProfileRepin({
            profileId: "lin-std",
            currentRevision: "p5",
            lifetime: "dedicated",
            pinnedSnapshot: repin1.snapshot,
            candidate: { ...profile, revision: "p5" },
            allProfiles: [{ ...profile, revision: "p5" }],
            candidateCaps: r1WidenedCaps,
            fetchCaps: async () => r1WidenedCaps,
        });
        assert.deepEqual(repin2.snapshot.tools, ["bash", "view"], "clamped tools must NOT widen on subsequent same-revision repin");
        assert.equal(repin2.snapshot.builtInFamiliesDigest, digestV1);

        // 3. Dual-read rollback compatibility for Windows snapshots:
        //    When provider supplies BOTH builtInToolsDigest and legacyBuiltInToolsDigest, snapshot persists
        //    builtInFamiliesDigest AND legacy builtInToolsDigest (never derived from full catalog).
        //    New code compares builtInFamiliesDigest FIRST; rolled-back old code reads builtInToolsDigest.
        const psLegacyDigest = computeToolsSandboxBuiltInToolsDigest([POWERSHELL_DESC]);
        const winProfile = { ...profile, profileId: "win-std", revision: "w4", programs: ["pwsh"], supportsBackground: false, accessSummary: "Windows container" };
        const dualReadWinSnap = buildToolsSandboxProfileSnapshot(winProfile, {
            tools: ["powershell", "view"],
            builtInTools: [VIEW_DESC, POWERSHELL_DESC],
            builtInToolsDigest: digestV1,
            legacyBuiltInToolsDigest: psLegacyDigest,
            sandboxOs: "windows",
            supportsScripts: false,
        });
        assert.equal(dualReadWinSnap.builtInFamiliesDigest, digestV1);
        assert.equal(dualReadWinSnap.builtInToolsDigest, psLegacyDigest);
        // Never derives legacy builtInToolsDigest from builtInTools when legacyBuiltInToolsDigest is omitted!
        const noLegacyWinSnap = buildToolsSandboxProfileSnapshot(winProfile, {
            tools: ["powershell", "view"],
            builtInTools: [VIEW_DESC, POWERSHELL_DESC],
            builtInToolsDigest: digestV1,
            sandboxOs: "windows",
            supportsScripts: false,
        });
        assert.equal(noLegacyWinSnap.builtInFamiliesDigest, digestV1);
        assert.equal(noLegacyWinSnap.builtInToolsDigest, undefined);
        // New code compares builtInFamiliesDigest FIRST: family drift fails even when legacyBuiltInToolsDigest matches!
        assert.equal(
            checkToolsSandboxSameRevisionCompatibility({
                pinned: dualReadWinSnap,
                candidateCaps: {
                    sandboxOs: "windows",
                    builtInToolsDigest: digestV2,
                    legacyBuiltInToolsDigest: psLegacyDigest,
                },
            }).compatible,
            false,
        );

        // 3b. Legacy Windows snapshot (builtInToolsDigest = PowerShell-only digest, no builtInFamiliesDigest):
        //     verifies directly against provider-returned legacyBuiltInToolsDigest (no extra provider call),
        //     or PowerShell subset of candidate builtInTools; fails closed when missing or mismatched!
        const legacyWinSnap = {
            revision: "w3",
            accessSummary: "Windows container",
            modes: ["dedicated"],
            programs: ["pwsh"],
            supportsBackground: false,
            tools: ["powershell", "view"],
            supportsScripts: false,
            sandboxOs: "windows",
            builtInToolsDigest: psLegacyDigest,
        };
        // Direct match via legacyBuiltInToolsDigest (family-less call without builtInTools -> zero extra calls)
        assert.equal(
            checkToolsSandboxSameRevisionCompatibility({
                pinned: legacyWinSnap,
                candidateCaps: {
                    sandboxOs: "windows",
                    builtInToolsDigest: digestV1,
                    legacyBuiltInToolsDigest: psLegacyDigest,
                },
            }).compatible,
            true,
        );
        // Mismatch via legacyBuiltInToolsDigest fails closed
        assert.equal(
            checkToolsSandboxSameRevisionCompatibility({
                pinned: legacyWinSnap,
                candidateCaps: {
                    sandboxOs: "windows",
                    builtInToolsDigest: digestV1,
                    legacyBuiltInToolsDigest: "f".repeat(64),
                },
            }).compatible,
            false,
        );
        // Match via builtInTools PowerShell subset when legacyBuiltInToolsDigest omitted
        assert.equal(
            checkToolsSandboxSameRevisionCompatibility({
                pinned: legacyWinSnap,
                candidateCaps: {
                    sandboxOs: "windows",
                    builtInTools: [VIEW_DESC, POWERSHELL_DESC],
                    builtInToolsDigest: digestV1,
                },
            }).compatible,
            true,
        );
        assert.equal(
            checkToolsSandboxSameRevisionCompatibility({
                pinned: legacyWinSnap,
                candidateCaps: {
                    sandboxOs: "windows",
                    builtInTools: [VIEW_DESC, { ...POWERSHELL_DESC, description: "CHANGED" }],
                    builtInToolsDigest: digestV1,
                },
            }).compatible,
            false,
        );
        // Unverified (neither legacyBuiltInToolsDigest nor PowerShell descriptors supplied) fails closed
        assert.equal(
            checkToolsSandboxSameRevisionCompatibility({
                pinned: legacyWinSnap,
                candidateCaps: {
                    sandboxOs: "windows",
                    builtInToolsDigest: digestV1,
                },
            }).compatible,
            false,
        );

        // Session open forwards toolFamily to provider.getExecutorCapabilities
        const seenRequests = [];
        const provider = {
            id: "prov-cat",
            async listProfiles() { return [profile]; },
            async getExecutorCapabilities(req) {
                seenRequests.push(req);
                return {
                    tools: ["view", "bash"],
                    builtInTools: req.toolFamily === "codex" ? [VIEW_DESC, RG_DESC] : [VIEW_DESC, BASH_DESC],
                    builtInToolsDigest: digestV1,
                    sandboxOs: "linux",
                    supportsScripts: false,
                };
            },
            async acquire() { throw new Error("should not start compute on discovery"); },
            async releaseSession() {}, async stop() {}, async release() {},
        };
        const registry = new ToolsSandboxProviderRegistry();
        registry.register(provider);
        const openRes = await resolveToolsSandboxSessionOpenCapabilities(
            registry.get("prov-cat"),
            {
                providerId: "prov-cat",
                profileId: "lin-std",
                profileRevision: "r1",
                allocationId: "alloc-1",
                lifetime: "dedicated",
                profileSnapshot: snapWithDigest,
            },
            { toolFamily: "codex" },
        );
        assert.equal(seenRequests.length, 1);
        assert.equal(seenRequests[0].toolFamily, "codex");
        assert.deepEqual(openRes.capabilities.builtInTools?.map((t) => t.name), ["view", "rg"]);
    });

    it("keeps unfamiliar tools off native subagents and preserves read-only swarm-explore and Windows child PowerShell denial", () => {
        const table = buildToolsSandboxRoutingTable({
            binding: WINDOWS_BINDING,
            workerBuiltInNames: ["view", "grep"],
            registeredTools: [],
            systemToolNames: ["wait"],
            mcpServers: {},
            grants: { allowedTools: null },
            executorCapabilities: {
                tools: ["view", "powershell", "symbol_index"],
                builtInTools: [VIEW_DESC, POWERSHELL_DESC, SYMBOL_INDEX_DESC],
                sandboxOs: "windows",
            },
        });
        const filtered = filterManagedCustomAgents(
            [
                { name: "swarm-explore", tools: ["view", "powershell", "symbol_index"] },
                { name: "swarm-task", tools: ["view", "powershell"] },
            ],
            WINDOWS_BINDING,
            table,
        );
        // swarm-explore is read-only and refuses symbol_index (write)
        assert.equal(filtered.refused.some((r) => r.name === "swarm-explore"), true);
        // swarm-task drops powershell (Windows child PowerShell denial) and keeps view
        assert.deepEqual([...(filtered.admittedToolsByAgent.get("swarm-task") ?? [])], ["view"]);

        // Default native subagent tool list (NATIVE_SUBAGENT_TOOLS) never admits unfamiliar symbol_index
        const defaultFiltered = filterManagedCustomAgents(
            [{ name: "swarm-task" }],
            WINDOWS_BINDING,
            table,
        );
        assert.equal(defaultFiltered.admittedToolsByAgent.get("swarm-task")?.has("symbol_index"), false);
        assert.equal(defaultFiltered.admittedToolsByAgent.get("swarm-task")?.has("powershell"), false);
        assert.equal(defaultFiltered.admittedToolsByAgent.get("swarm-task")?.has("view"), true);
        assert.equal(
            resolveNativeTaskSandboxAccess({
                parentBinding: WINDOWS_BINDING,
                parentRoutingTable: table,
                taskName: "swarm-explore",
                requestedTools: ["view", "symbol_index"],
                readOnlyTask: true,
            }).ok,
            false,
        );
    });

    it("repins stopped legacy Linux (p5->p6) and Windows (w3->w4) sandboxes across BOTH session-open and allocation paths with zero extra calls and persists new/dual-read digests", async () => {
        const linP6Digest = "3".repeat(64);
        const winW4Digest = "4".repeat(64);
        const winPsLegacyDigest = computeToolsSandboxBuiltInToolsDigest([POWERSHELL_DESC]);

        const linP6Profile = {
            profileId: "lin-std",
            revision: "p6",
            label: "Linux Standard",
            accessSummary: "Isolated container",
            modes: ["dedicated"],
            available: true,
            programs: ["bash"],
            supportsBackground: true,
        };
        const winW4Profile = {
            profileId: "win-std",
            revision: "w4",
            label: "Windows Standard",
            accessSummary: "Windows container",
            modes: ["dedicated"],
            available: true,
            programs: ["pwsh"],
            supportsBackground: false,
        };

        const capsCalls = [];
        const provider = {
            id: "prov-repin-e2e",
            async listProfiles() {
                return [linP6Profile, winW4Profile];
            },
            async getExecutorCapabilities(req) {
                capsCalls.push({ profileId: req.profileId, rev: req.profileRevision, family: req.toolFamily ?? null });
                if (req.profileId === "lin-std" && req.profileRevision === "p6") {
                    return {
                        tools: ["bash", "view"],
                        ...(req.toolFamily ? { builtInTools: [BASH_DESC, VIEW_DESC] } : {}),
                        builtInToolsDigest: linP6Digest,
                        sandboxOs: "linux",
                        mcpServers: [],
                        supportsScripts: false,
                    };
                }
                if (req.profileId === "win-std" && req.profileRevision === "w4") {
                    return {
                        tools: ["powershell", "view"],
                        ...(req.toolFamily ? { builtInTools: [POWERSHELL_DESC, VIEW_DESC] } : {}),
                        builtInToolsDigest: winW4Digest,
                        legacyBuiltInToolsDigest: winPsLegacyDigest,
                        sandboxOs: "windows",
                        mcpServers: [],
                        supportsScripts: false,
                    };
                }
                throw new Error(`unexpected caps request: ${JSON.stringify(req)}`);
            },
            async acquire(req) {
                return {
                    kind: "managed",
                    startId: `start-${req.binding.profileRevision}`,
                    catalogDigest: req.catalog.digest,
                    workspaceRevision: req.workspace?.revision ?? "wrev-1",
                    sandbox: {
                        async invoke(call) {
                            return { callId: call.ref.callId, ref: call.ref, result: `ok:${req.binding.profileRevision}:${call.name}`, jobTreeState: "exited" };
                        },
                        async lookup() { return { status: "unknown", jobTreeState: "unknown" }; },
                        async cancel() {},
                        async readOutput() { return new Uint8Array(); },
                    },
                };
            },
            async releaseSession() {}, async stop() {}, async release() {},
        };

        const providers = new ToolsSandboxProviderRegistry();
        providers.register(provider);
        const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();

        // 1. Linux stopped legacy p5 -> p6 (session open + allocation mint)
        const linP5Snapshot = {
            revision: "p5",
            accessSummary: "Isolated container",
            modes: ["dedicated"],
            programs: ["bash"],
            supportsBackground: true,
            tools: ["bash", "view"],
            supportsScripts: false,
        };
        authority.registerDedicatedSandbox({
            sandboxId: "sbx-lin-p5",
            ownerId: "entra:user1",
            providerId: provider.id,
            profileId: "lin-std",
            profileRevision: "p5",
            profileSnapshot: linP5Snapshot,
            workspaceRef: "ws:lin-p5",
            workspaceRevision: "wrev-1",
        });
        authority.bindSession({ sessionId: "sess-lin-p5", lifetimeId: "life-lin-p5", kind: "dedicated", sandboxId: "sbx-lin-p5" });

        // Session open (family-selected) succeeds cleanly on p5 -> p6
        const linOpen = await resolveToolsSandboxSessionOpenCapabilities(
            providers.get(provider.id),
            {
                providerId: provider.id,
                profileId: "lin-std",
                profileRevision: "p5",
                allocationId: null,
                lifetime: "dedicated",
                profileSnapshot: linP5Snapshot,
            },
            { toolFamily: "standard" },
        );
        assert.equal(linOpen.capabilities.builtInToolsDigest, linP6Digest);
        assert.deepEqual(linOpen.capabilities.builtInTools?.map((t) => t.name).sort(), ["bash", "view"]);

        // Allocation mint + invoke repins to p6 and persists builtInFamiliesDigest
        const dispatcher = new ToolsSandboxDispatcher({ providers, authority, journal, writerLeases, ownerId: "entra:user1" });
        const linCatalogTools = [BASH_DESC, VIEW_DESC].map((d) => ({ name: d.name, inputSchema: d.inputSchema }));
        const linRes = await dispatcher.invoke({
            sessionId: "sess-lin-p5",
            role: "agent",
            callId: "call-lin-p5-1",
            turnId: "t1",
            sourceCallId: "sc1",
            name: "view",
            arguments: { path: "README.md" },
            executionClass: "read",
            catalog: {
                ref: buildToolsSandboxCatalogRef("lin-std", "p6", "v2"),
                digest: computeToolsSandboxCatalogDigest(linCatalogTools),
                tools: linCatalogTools,
            },
            workspace: {
                workspaceRef: "ws:lin-p5",
                revision: "wrev-1",
                folders: [{ name: "work", sourceRef: "src:w", checkoutRef: "chk:w", readOnly: false, required: true }],
                workingDirectory: { folder: "work", relativePath: "" },
            },
        });
        assert.equal(linRes.result, "ok:p6:view");
        const linUpdated = await authority.getToolsSandbox("sbx-lin-p5");
        assert.equal(linUpdated.profileRevision, "p6");
        assert.equal(linUpdated.profileSnapshot?.builtInFamiliesDigest, linP6Digest);
        assert.equal(linUpdated.profileSnapshot?.builtInToolsDigest, undefined);
        assert.deepEqual(linUpdated.profileSnapshot?.tools, ["bash", "view"]);

        // 2. Windows stopped legacy w3 -> w4 (session open + allocation mint) with ZERO extra provider calls
        const winW3Snapshot = {
            revision: "w3",
            accessSummary: "Windows container",
            modes: ["dedicated"],
            programs: ["pwsh"],
            supportsBackground: false,
            tools: ["powershell", "view"],
            supportsScripts: false,
            sandboxOs: "windows",
            builtInToolsDigest: winPsLegacyDigest,
        };
        authority.registerDedicatedSandbox({
            sandboxId: "sbx-win-w3",
            ownerId: "entra:user1",
            providerId: provider.id,
            profileId: "win-std",
            profileRevision: "w3",
            profileSnapshot: winW3Snapshot,
            workspaceRef: "ws:win-w3",
            workspaceRevision: "wrev-1",
        });
        authority.bindSession({ sessionId: "sess-win-w3", lifetimeId: "life-win-w3", kind: "dedicated", sandboxId: "sbx-win-w3" });

        capsCalls.length = 0;
        const winOpen = await resolveToolsSandboxSessionOpenCapabilities(
            providers.get(provider.id),
            {
                providerId: provider.id,
                profileId: "win-std",
                profileRevision: "w3",
                allocationId: null,
                lifetime: "dedicated",
                profileSnapshot: winW3Snapshot,
            },
            { toolFamily: "standard" },
        );
        assert.equal(winOpen.capabilities.builtInToolsDigest, winW4Digest);
        assert.equal(capsCalls.length, 1, "session open for legacy Windows w3->w4 must make exactly 1 provider caps call");

        capsCalls.length = 0;
        const winCatalogTools = [POWERSHELL_DESC, VIEW_DESC].map((d) => ({ name: d.name, inputSchema: d.inputSchema }));
        const winRes = await dispatcher.invoke({
            sessionId: "sess-win-w3",
            role: "agent",
            callId: "call-win-w3-1",
            turnId: "t1",
            sourceCallId: "sc1",
            name: "view",
            arguments: { path: "README.md" },
            executionClass: "read",
            catalog: {
                ref: buildToolsSandboxCatalogRef("win-std", "w4", "v2"),
                digest: computeToolsSandboxCatalogDigest(winCatalogTools),
                tools: winCatalogTools,
            },
            workspace: {
                workspaceRef: "ws:win-w3",
                revision: "wrev-1",
                folders: [{ name: "work", sourceRef: "src:w", checkoutRef: "chk:w", readOnly: false, required: true }],
                workingDirectory: { folder: "work", relativePath: "" },
            },
        });
        assert.equal(winRes.result, "ok:w4:view");
        assert.equal(capsCalls.length, 1, "allocation repin for legacy Windows w3->w4 must make exactly 1 family-less provider caps call (zero extra calls)");
        assert.equal(capsCalls[0].family, null);
        const winUpdated = await authority.getToolsSandbox("sbx-win-w3");
        assert.equal(winUpdated.profileRevision, "w4");
        assert.equal(winUpdated.profileSnapshot?.builtInFamiliesDigest, winW4Digest);
        assert.equal(winUpdated.profileSnapshot?.builtInToolsDigest, winPsLegacyDigest, "dual-read rollback compatibility keeps legacyBuiltInToolsDigest in builtInToolsDigest");
        assert.deepEqual(winUpdated.profileSnapshot?.tools, ["powershell", "view"]);
    });

    it("F2: refuses supplied invalid family/legacy digests at initial snapshot, mint, and comparisons while preserving minimal and no-native empty cases", async () => {
        const profile = {
            profileId: "lin-f2",
            revision: "r1",
            label: "Linux F2",
            accessSummary: "Isolated container",
            modes: ["dedicated"],
            available: true,
            programs: ["bash"],
            supportsBackground: false,
        };
        const r2Profile = { ...profile, revision: "r2" };
        const validDigest = "a".repeat(64);

        // Invalid / empty / non-string / uppercase digests MUST throw INVALID_INPUT at buildToolsSandboxProfileSnapshot
        for (const bad of ["", "   ", "not-a-sha256", "A".repeat(64), 12345, {}]) {
            assert.throws(
                () => buildToolsSandboxProfileSnapshot(profile, {
                    tools: ["view"],
                    builtInToolsDigest: bad,
                    sandboxOs: "linux",
                }),
                (err) => err instanceof ToolsSandboxError && err.code === "INVALID_INPUT",
                `builtInToolsDigest=${JSON.stringify(bad)} must throw INVALID_INPUT`,
            );
            assert.throws(
                () => buildToolsSandboxProfileSnapshot(profile, {
                    tools: ["powershell"],
                    builtInToolsDigest: validDigest,
                    legacyBuiltInToolsDigest: bad,
                    sandboxOs: "windows",
                }),
                (err) => err instanceof ToolsSandboxError && err.code === "INVALID_INPUT",
                `legacyBuiltInToolsDigest=${JSON.stringify(bad)} must throw INVALID_INPUT`,
            );
        }

        // Initial mint (pinnedSnapshot: null) with malformed candidate digest MUST refuse explicitly (never store undigested)
        await assert.rejects(
            () => verifyToolsSandboxProfileRepin({
                profileId: "lin-f2",
                currentRevision: "r1",
                lifetime: "dedicated",
                pinnedSnapshot: null,
                candidate: profile,
                allProfiles: [profile],
                candidateCaps: { tools: ["view"], builtInToolsDigest: "bad-digest", sandboxOs: "linux", supportsScripts: false },
                fetchCaps: async () => null,
            }),
            (err) => err instanceof ToolsSandboxError && err.code === "INVALID_INPUT",
        );

        // Existing snapshot comparisons refuse empty/non-string/uppercase candidate or pinned digests
        const validSnap = buildToolsSandboxProfileSnapshot(profile, {
            tools: ["view"],
            builtInToolsDigest: validDigest,
            sandboxOs: "linux",
            supportsScripts: false,
        });
        for (const bad of ["", "   ", "bad", "A".repeat(64), 42]) {
            assert.equal(
                checkToolsSandboxSameRevisionCompatibility({
                    pinned: validSnap,
                    candidateCaps: { sandboxOs: "linux", builtInToolsDigest: bad },
                }).compatible,
                false,
                `same-rev must refuse candidate builtInToolsDigest=${JSON.stringify(bad)}`,
            );
            assert.equal(
                checkToolsSandboxSameRevisionCompatibility({
                    pinned: { ...validSnap, builtInFamiliesDigest: bad },
                    candidateCaps: { sandboxOs: "linux", builtInToolsDigest: validDigest },
                }).compatible,
                false,
                `same-rev must refuse pinned builtInFamiliesDigest=${JSON.stringify(bad)}`,
            );
        }

        // A new revision with a malformed digest is refused too, and its snapshot is never stored
        const legacyLinuxR1 = buildToolsSandboxProfileSnapshot(profile, { tools: ["view"], supportsScripts: false });
        assert.equal(legacyLinuxR1.builtInFamiliesDigest, undefined);
        await assert.rejects(
            () => verifyToolsSandboxProfileRepin({
                profileId: "lin-f2",
                currentRevision: "r1",
                lifetime: "dedicated",
                pinnedSnapshot: legacyLinuxR1,
                candidate: r2Profile,
                allProfiles: [r2Profile],
                candidateCaps: { tools: ["view"], builtInToolsDigest: "bad-digest", sandboxOs: "linux", supportsScripts: false },
                fetchCaps: async () => null,
            }),
            (err) => err instanceof ToolsSandboxProviderError && err.code === "PROFILE_UNAVAILABLE" && /cannot take over/.test(err.message),
        );

        // Valid minimal provider (omits getExecutorCapabilities -> candidateCaps: null, tools: [])
        // AND valid no-native empty provider (tools: [], builtInTools: []) pass without a digest!
        const minimalNoCapsSnap = buildToolsSandboxProfileSnapshot({ ...profile, programs: [] }, null);
        assert.deepEqual(minimalNoCapsSnap.tools, []);
        assert.equal(minimalNoCapsSnap.builtInFamiliesDigest, undefined);
        assert.deepEqual(
            checkToolsSandboxProfileRepinCompatibility({
                pinned: minimalNoCapsSnap,
                candidate: { ...r2Profile, programs: [] },
                lifetime: "dedicated",
                candidateCaps: null,
            }),
            { compatible: true },
        );
        const emptySnap = buildToolsSandboxProfileSnapshot(
            { ...profile, programs: [] },
            { tools: [], builtInTools: [], sandboxOs: "linux", supportsScripts: false },
        );
        assert.deepEqual(emptySnap.tools, []);
        assert.equal(emptySnap.builtInFamiliesDigest, undefined);
        assert.deepEqual(
            checkToolsSandboxProfileRepinCompatibility({
                pinned: emptySnap,
                candidate: { ...r2Profile, programs: [] },
                lifetime: "dedicated",
                candidateCaps: { tools: [], builtInTools: [], sandboxOs: "linux", supportsScripts: false },
            }),
            { compatible: true },
        );
    });

    it("F3: a Windows sandbox without a saved digest takes a new revision, and a Linux image never replaces Windows", async () => {
        const winW3 = {
            revision: "w3",
            accessSummary: "Windows container",
            modes: ["dedicated"],
            programs: ["pwsh"],
            supportsBackground: false,
            tools: ["powershell", "view"],
            supportsScripts: false,
            sandboxOs: "windows",
            // Neither builtInFamiliesDigest nor builtInToolsDigest!
        };
        const winW4Profile = {
            profileId: "win-f3",
            revision: "w4",
            label: "Windows",
            accessSummary: "Windows container",
            modes: ["dedicated"],
            available: true,
            programs: ["pwsh"],
            supportsBackground: false,
        };
        const validDigest = "b".repeat(64);

        const caps = { tools: ["powershell", "view"], builtInToolsDigest: validDigest, sandboxOs: "windows", supportsScripts: false };
        const repin = (candidateCaps) => verifyToolsSandboxProfileRepin({
            profileId: "win-f3",
            currentRevision: "w3",
            lifetime: "dedicated",
            pinnedSnapshot: winW3,
            candidate: winW4Profile,
            allProfiles: [winW4Profile],
            candidateCaps,
            fetchCaps: async () => null,
        });
        // With and without the definitions of one family
        for (const candidateCaps of [caps, { ...caps, builtInTools: [POWERSHELL_DESC, VIEW_DESC] }]) {
            assert.deepEqual(checkToolsSandboxProfileRepinCompatibility({ pinned: winW3, candidate: winW4Profile, lifetime: "dedicated", candidateCaps }), { compatible: true });
            const { snapshot } = await repin(candidateCaps);
            assert.equal(snapshot.revision, "w4");
            assert.equal(snapshot.builtInFamiliesDigest, validDigest);
        }
        await assert.rejects(
            () => repin({ ...caps, sandboxOs: "linux" }),
            (err) => err instanceof ToolsSandboxProviderError && err.code === "PROFILE_UNAVAILABLE" && err.retryable === false && /sandbox OS changed/.test(err.message),
        );
    });

    it("F4 + exact-case registered ceiling: Windows native children are denied Bash AND PowerShell (listing & call) without restricting Windows parent discovery", async () => {
        const readBashDesc = { name: "read_bash", description: "Read bash", inputSchema: { type: "object", properties: {} } };
        const stopBashDesc = { name: "stop_bash", description: "Stop bash", inputSchema: { type: "object", properties: {} } };
        const listBashDesc = { name: "list_bash", description: "List bash", inputSchema: { type: "object", properties: {} } };

        // Generic Windows provider offering bash + read_bash + stop_bash + list_bash + powershell + view
        const winWithBashTable = buildToolsSandboxRoutingTable({
            binding: {
                ...WINDOWS_BINDING,
                profileSnapshot: {
                    revision: "w4",
                    accessSummary: "Windows container",
                    modes: ["dedicated"],
                    programs: ["pwsh", "bash"],
                    supportsBackground: true,
                    tools: ["view", "powershell", "bash", "read_bash", "stop_bash", "list_bash", "read_file"],
                    supportsScripts: false,
                    sandboxOs: "windows",
                    builtInFamiliesDigest: "c".repeat(64),
                },
            },
            workerBuiltInNames: ["view", "bash", "read_bash", "stop_bash", "list_bash"],
            registeredTools: [
                { name: "read_file", source: "registered", sandboxExecutionClass: "read" },
                // Exact-case ceiling negative: pinned has "read_file", NOT "Read_File"
                { name: "Read_File", source: "registered", sandboxExecutionClass: "read" },
            ],
            systemToolNames: ["wait"],
            mcpServers: {},
            grants: { allowedTools: null },
            executorCapabilities: {
                tools: ["view", "powershell", "bash", "read_bash", "stop_bash", "list_bash", "read_file", "Read_File"],
                builtInTools: [VIEW_DESC, POWERSHELL_DESC, BASH_DESC, readBashDesc, stopBashDesc, listBashDesc],
                builtInToolsDigest: "c".repeat(64),
                sandboxOs: "windows",
            },
        });

        // Parent still discovers bash + powershell + view + exact-case read_file (never Read_File)
        assert.equal(winWithBashTable.routeFor("bash").route, "managed_write");
        assert.equal(winWithBashTable.routeFor("powershell").route, "managed_write");
        assert.equal(winWithBashTable.routeFor("read_file").route, "managed_read");
        assert.equal(winWithBashTable.routeFor("Read_File").route, "refuse");

        // Native child listing: BOTH bash family and powershell family are omitted on Windows!
        const childAccess = resolveNativeTaskSandboxAccess({
            parentBinding: WINDOWS_BINDING,
            parentRoutingTable: winWithBashTable,
            taskName: "swarm-task",
            requestedTools: ["view", "bash", "read_bash", "stop_bash", "list_bash", "powershell"],
            readOnlyTask: false,
        });
        assert.equal(childAccess.ok, true);
        if (childAccess.ok) {
            assert.deepEqual(childAccess.admittedTools, ["view"]);
        }

        const filtered = filterManagedCustomAgents(
            [{ name: "swarm-task", tools: ["view", "bash", "read_bash", "stop_bash", "list_bash", "powershell"] }],
            WINDOWS_BINDING,
            winWithBashTable,
        );
        assert.deepEqual([...(filtered.admittedToolsByAgent.get("swarm-task") ?? [])], ["view"]);

        // Linux native child STILL gets bash as before
        const linTable = buildToolsSandboxRoutingTable({
            binding: LINUX_BINDING,
            workerBuiltInNames: ["view", "bash"],
            registeredTools: [],
            systemToolNames: ["wait"],
            mcpServers: {},
            grants: { allowedTools: null },
            executorCapabilities: {
                tools: ["view", "bash"],
                builtInTools: [VIEW_DESC, BASH_DESC],
                builtInToolsDigest: "d".repeat(64),
                sandboxOs: "linux",
            },
        });
        const linChild = resolveNativeTaskSandboxAccess({
            parentBinding: LINUX_BINDING,
            parentRoutingTable: linTable,
            taskName: "swarm-task",
            requestedTools: ["view", "bash"],
            readOnlyTask: false,
        });
        assert.equal(linChild.ok, true);
        if (linChild.ok) {
            assert.deepEqual(linChild.admittedTools, ["view", "bash"]);
        }

        // SessionManager onPreToolUse denies BOTH PowerShell and Bash child calls on Windows
        const { SessionManager } = sdk;
        const fs = await import("node:fs");
        const os = await import("node:os");
        const path = await import("node:path");
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-f4-win-child-"));
        const provider = {
            id: "prov-f4",
            async listProfiles() { return []; },
            async acquire() { throw new Error("unused"); },
            async releaseSession() {}, async stop() {}, async release() {},
        };
        const reg = new ToolsSandboxProviderRegistry();
        reg.register(provider);
        const { authority: auth, journal, writerLeases } = createInMemoryToolsSandboxStores();
        auth.registerDedicatedSandbox({
            sandboxId: "sbx-f4",
            ownerId: "entra:user1",
            providerId: provider.id,
            profileId: "win-f4",
            profileRevision: "w4",
            workspaceRef: "ws:f4",
            workspaceRevision: "wrev-1",
        });
        auth.bindSession({ sessionId: "sess-f4", lifetimeId: "life-f4", kind: "dedicated", sandboxId: "sbx-f4" });
        const sm = new SessionManager(undefined, null, {}, tmpDir);
        sm.setFactStore({ readFacts: async () => [], storeFact: async () => ({ stored: true }), deleteFact: async () => ({ deleted: true }) });
        sm.setToolsSandboxRuntime({
            providers: reg,
            authority: auth,
            journal,
            writerLeases,
            describeWorkspace: async () => ({
                workspaceRef: "ws:f4",
                revision: "wrev-1",
                folders: [{ name: "work", sourceRef: "src:w", checkoutRef: "chk:w", readOnly: false, required: true }],
                workingDirectory: { folder: "work", relativePath: "" },
            }),
            resolveSessionOpenCapabilities: async () => ({
                capabilities: {
                    tools: ["view", "powershell", "bash", "read_bash", "stop_bash", "list_bash"],
                    builtInTools: [VIEW_DESC, POWERSHELL_DESC, BASH_DESC, readBashDesc, stopBashDesc, listBashDesc],
                    builtInToolsDigest: "c".repeat(64),
                    sandboxOs: "windows",
                    mcpServers: [],
                    supportsScripts: false,
                },
            }),
        });
        sm._getClient = async () => ({});
        sm._listWorkerCliBuiltInNames = async () => ["view", "bash", "read_bash", "stop_bash", "list_bash"];
        let capturedHooks = null;
        sm._createCopilotSession = async (_client, cfg) => {
            fs.mkdirSync(path.join(tmpDir, cfg.sessionId), { recursive: true });
            capturedHooks = cfg.hooks;
            const defs = Array.isArray(cfg.tools) ? cfg.tools : (cfg.tools?.definitions ?? []);
            const excluded = new Set(cfg.excludedTools ?? cfg.tools?.excludedTools ?? []);
            return {
                on: () => () => {},
                destroy: async () => {},
                disconnect: async () => {},
                abort: async () => {},
                rpc: {
                    tools: {
                        getCurrentMetadata: async () => ({
                            tools: defs
                                .filter((t) => t?.name && !excluded.has(t.name) && !excluded.has(`custom:${t.name}`))
                                .map((t) => ({ name: t.name, parameters: t.parameters ?? { type: "object", properties: {} } })),
                        }),
                    },
                },
            };
        };
        try {
            await sm.getOrCreate("sess-f4", {}, { turnIndex: 0 });
            assert.ok(capturedHooks?.onPreToolUse);
            for (const shellName of ["bash", "read_bash", "stop_bash", "list_bash", "powershell", "read_powershell"]) {
                const res = await capturedHooks.onPreToolUse(
                    { toolName: shellName, sessionId: "child-session-id", toolArgs: {} },
                    { sessionId: "sess-f4" },
                );
                assert.equal(res?.permissionDecision, "deny", `Windows child call to ${shellName} must be denied in onPreToolUse`);
            }
            // Parent itself can still invoke bash when generic Windows provider offers it
            const parentBash = await capturedHooks.onPreToolUse(
                { toolName: "bash", sessionId: "sess-f4", toolArgs: {} },
                { sessionId: "sess-f4" },
            );
            assert.notEqual(parentBash?.permissionDecision, "deny", "Windows parent keeps access to provider-offered bash");
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});
