import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
    MAX_TOOLS_SANDBOX_AGENT_INSTRUCTIONS_LENGTH,
    SessionManager,
    TOOLS_SANDBOX_OPERATION_SPECS,
    ToolsSandboxManagementService,
    ToolsSandboxProviderRegistry,
    buildToolsSandboxProfileSnapshot,
    checkToolsSandboxProfileRepinCompatibility,
    isToolsSandboxError,
    isToolsSandboxProviderError,
    runToolsSandboxOperation,
    toPublicToolsSandboxProfile,
    validateToolsSandboxProfile,
} from "../../dist/index.js";
import { ModelProviderRegistry } from "../../dist/model-providers.js";
import { InMemoryToolsSandboxManagementStore } from "../helpers/in-memory-tools-sandbox-store.mjs";
import {
    formatManagedBuiltInToolHint,
    formatManagedSandboxProfileInstructions,
    resolveUnpinnedManagedProfileInstructions,
    withManagedBuiltInToolHint,
} from "../../dist/session-manager.js";
import { createInMemoryToolsSandboxStores } from "../../dist/testing/index.js";
import { ToolsSandboxDispatcher } from "../../dist/tools-sandbox-journal.js";
import { resolveToolsSandboxSessionOpenCapabilities } from "../../dist/worker.js";
import { toolSandboxesOn } from "../helpers/tools-sandbox-flag-on.mjs";

function makeProfile(overrides = {}) {
    return {
        profileId: "profile-notes",
        revision: "r1",
        label: "Sandbox profile",
        accessSummary: "Workspace only",
        modes: ["dedicated", "shared"],
        available: true,
        programs: ["bash", "git"],
        supportsBackground: true,
        ...overrides,
    };
}

describe("ToolsSandboxProfile.agentInstructions normalization, snapshot, repin, and managed system message", () => {
    it("normalizes optional agentInstructions and enforces type, NUL, and 2,000-character limits", () => {
        const omitted = validateToolsSandboxProfile(makeProfile());
        assert.equal(Object.hasOwn(omitted, "agentInstructions"), false);

        const blank = validateToolsSandboxProfile(makeProfile({ agentInstructions: "   \n\t  " }));
        assert.equal(Object.hasOwn(blank, "agentInstructions"), false);

        const trimmed = validateToolsSandboxProfile(makeProfile({
            agentInstructions: "  \nNetwork is proxy-only for github.com; no DNS.\n  ",
        }));
        assert.equal(trimmed.agentInstructions, "Network is proxy-only for github.com; no DNS.");
        assert.equal(Object.isFrozen(trimmed), true);

        const maxText = "x".repeat(MAX_TOOLS_SANDBOX_AGENT_INSTRUCTIONS_LENGTH);
        const atLimit = validateToolsSandboxProfile(makeProfile({
            agentInstructions: `  ${maxText}  `,
        }));
        assert.equal(atLimit.agentInstructions, maxText);

        const tooLong = "x".repeat(MAX_TOOLS_SANDBOX_AGENT_INSTRUCTIONS_LENGTH + 1);
        assert.throws(
            () => validateToolsSandboxProfile(makeProfile({ agentInstructions: tooLong })),
            (err) => isToolsSandboxError(err) && err.code === "INVALID_INPUT",
        );

        for (const badNul of ["\u0000", "before\u0000after", "  \u0000  "]) {
            assert.throws(
                () => validateToolsSandboxProfile(makeProfile({ agentInstructions: badNul })),
                (err) => isToolsSandboxError(err) && err.code === "INVALID_INPUT",
            );
        }

        for (const nonString of [null, 42, true, [], { text: "hi" }]) {
            assert.throws(
                () => validateToolsSandboxProfile(makeProfile({ agentInstructions: nonString })),
                (err) => isToolsSandboxError(err) && err.code === "INVALID_INPUT",
            );
        }
    });

    it("pins trimmed agentInstructions in ToolsSandboxProfileSnapshot and omits it when absent", () => {
        const withoutNotes = buildToolsSandboxProfileSnapshot(makeProfile());
        assert.equal(Object.hasOwn(withoutNotes, "agentInstructions"), false);

        const blankNotes = buildToolsSandboxProfileSnapshot(makeProfile({ agentInstructions: "  \t " }));
        assert.equal(Object.hasOwn(blankNotes, "agentInstructions"), false);

        const withNotes = buildToolsSandboxProfileSnapshot(
            makeProfile({ agentInstructions: "  Linux x86_64; bash and python3 installed.  " }),
            { tools: ["bash", "view"], supportsScripts: false },
        );
        assert.equal(withNotes.agentInstructions, "Linux x86_64; bash and python3 installed.");
        assert.equal(withNotes.revision, "r1");
    });

    it("allows repin when only agentInstructions changes and still refuses accessSummary changes", () => {
        const famDigest = "e".repeat(64);
        const snapR1 = buildToolsSandboxProfileSnapshot(
            makeProfile({ revision: "r1", agentInstructions: "Old operator notes." }),
            { tools: ["bash", "view"], builtInToolsDigest: famDigest, supportsScripts: false },
        );

        for (const lifetime of ["dedicated", "shared"]) {
            const changedNotes = checkToolsSandboxProfileRepinCompatibility({
                pinned: snapR1,
                candidate: makeProfile({ revision: "r2", agentInstructions: "Updated operator notes." }),
                lifetime,
                candidateCaps: { tools: ["bash", "view"], builtInToolsDigest: famDigest, supportsScripts: false },
            });
            assert.deepEqual(changedNotes, { compatible: true });

            const removedNotes = checkToolsSandboxProfileRepinCompatibility({
                pinned: snapR1,
                candidate: makeProfile({ revision: "r3" }),
                lifetime,
                candidateCaps: { tools: ["bash", "view"], builtInToolsDigest: famDigest, supportsScripts: false },
            });
            assert.deepEqual(removedNotes, { compatible: true });

            const legacyRowWithoutField = checkToolsSandboxProfileRepinCompatibility({
                pinned: buildToolsSandboxProfileSnapshot(makeProfile({ revision: "r0" }), {
                    tools: ["bash", "view"],
                    supportsScripts: false,
                }),
                candidate: makeProfile({ revision: "r1", agentInstructions: "Added operator notes." }),
                lifetime,
                candidateCaps: { tools: ["bash", "view"], builtInToolsDigest: famDigest, supportsScripts: false },
            });
            assert.deepEqual(legacyRowWithoutField, { compatible: true });

            const changedIso = checkToolsSandboxProfileRepinCompatibility({
                pinned: snapR1,
                candidate: makeProfile({
                    revision: "r4",
                    accessSummary: "Full internet",
                    agentInstructions: "Old operator notes.",
                }),
                lifetime,
                candidateCaps: { tools: ["bash", "view"], builtInToolsDigest: famDigest, supportsScripts: false },
            });
            assert.equal(changedIso.compatible, false);
        }
    });

    it("dispatcher repins a stopped sandbox when only agentInstructions changes and persists the new snapshot", async () => {
        let currentProfile = validateToolsSandboxProfile(makeProfile({
            revision: "r2",
            agentInstructions: "New revision notes: use HTTPS proxy for git.",
        }));
        const provider = {
            id: "fake-prov",
            async listProfiles() { return [currentProfile]; },
            async getExecutorCapabilities() { return { tools: ["bash", "view"], builtInToolsDigest: "f".repeat(64), supportsScripts: false }; },
            async acquire() {
                return {
                    kind: "managed",
                    startId: "start-r2",
                    workspaceRevision: "wrev-1",
                    catalogDigest: "cat-digest-1",
                    sandbox: {
                        invoke: async (call) => ({
                            callId: call.callId,
                            ref: call.ref,
                            result: "ok",
                            exitCode: 0,
                            jobTreeState: "exited",
                        }),
                        lookup: async () => ({ status: "notStarted" }),
                        cancel: async () => {},
                        readOutput: async () => new Uint8Array(),
                    },
                };
            },
            async releaseSession() {}, async stop() {}, async release() {},
        };
        const providers = new ToolsSandboxProviderRegistry();
        providers.register(provider);
        const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();

        const pinnedR1 = buildToolsSandboxProfileSnapshot(
            makeProfile({ revision: "r1", agentInstructions: "Old revision notes." }),
            { tools: ["bash", "view"], supportsScripts: false },
        );
        authority.registerDedicatedSandbox({
            sandboxId: "sb-repin-notes",
            ownerId: "dev:alice",
            providerId: "fake-prov",
            profileId: "profile-notes",
            profileRevision: "r1",
            profileSnapshot: pinnedR1,
            workspaceRef: "ws:1",
            workspaceRevision: "wrev-1",
        });
        authority.bindSession({
            sessionId: "sess-repin-notes",
            lifetimeId: "life-1",
            kind: "dedicated",
            sandboxId: "sb-repin-notes",
        });

        const dispatcher = new ToolsSandboxDispatcher({
            providers,
            authority,
            journal,
            writerLeases,
            ownerId: "worker-1",
        });

        const outcome = await dispatcher.invoke({
            sessionId: "sess-repin-notes",
            role: "agent",
            callId: "call-1",
            turnId: null,
            sourceCallId: "call-1",
            name: "view",
            arguments: { path: "README.md" },
            executionClass: "read",
            catalog: { ref: "cat-v1", digest: "cat-digest-1" },
            workspace: {
                workspaceRef: "ws:1",
                revision: "wrev-1",
                folders: [{ name: "work", sourceRef: "src:1", checkoutRef: "chk:1", readOnly: false, required: true }],
                workingDirectory: { folder: "work", relativePath: "" },
            },
            effectiveGrantsHash: "grants-1",
        });
        assert.equal(outcome.result, "ok");

        const updatedSb = await authority.getToolsSandbox("sb-repin-notes");
        assert.equal(updatedSb.profileRevision, "r2");
        assert.equal(updatedSb.profileSnapshot?.agentInstructions, "New revision notes: use HTTPS proxy for git.");
    });

    it("formats operator notes block and keeps withManagedBuiltInToolHint byte-identical when absent", () => {
        const noteText = "No outbound DNS; use proxy for github.com.";
        assert.equal(formatManagedSandboxProfileInstructions(undefined), null);
        assert.equal(formatManagedSandboxProfileInstructions(null), null);
        assert.equal(formatManagedSandboxProfileInstructions("   "), null);
        assert.equal(formatManagedSandboxProfileInstructions("bad\u0000text"), null);
        assert.equal(
            formatManagedSandboxProfileInstructions(`  ${noteText}  `),
            `Sandbox notes from the operator for this sandbox profile:\n${noteText}`,
        );

        const baseAppend = { mode: "append", content: "Base prompt" };
        const baseReplace = { mode: "replace", content: "Replaced prompt" };
        const baseCustomizeWith = {
            mode: "customize",
            sections: { custom_instructions: { action: "append", content: "Custom" } },
        };
        const baseCustomizeWithout = {
            mode: "customize",
            sections: { tone: { action: "replace", content: "Terse" } },
        };

        // Byte-identical when agentInstructions is omitted, undefined, null, or blank
        for (const base of [baseAppend, baseReplace, baseCustomizeWith, baseCustomizeWithout, undefined]) {
            const baseline = withManagedBuiltInToolHint(base, ["view", "grep"]);
            assert.deepEqual(withManagedBuiltInToolHint(base, ["view", "grep"], undefined), baseline);
            assert.deepEqual(withManagedBuiltInToolHint(base, ["view", "grep"], null), baseline);
            assert.deepEqual(withManagedBuiltInToolHint(base, ["view", "grep"], "  \n "), baseline);
        }
        assert.equal(withManagedBuiltInToolHint(baseAppend, ["bash"], undefined), baseAppend);

        // Present with file/search built-ins
        const expectedToolHint = formatManagedBuiltInToolHint(["view", "grep"]);
        const expectedBlock = `Sandbox notes from the operator for this sandbox profile:\n${noteText}`;

        const appended = withManagedBuiltInToolHint(baseAppend, ["view", "grep"], noteText);
        assert.equal(appended.content, `Base prompt\n\n${expectedToolHint}\n\n${expectedBlock}`);

        const replaced = withManagedBuiltInToolHint(baseReplace, ["view", "grep"], noteText);
        assert.equal(replaced.content, `Replaced prompt\n\n${expectedToolHint}\n\n${expectedBlock}`);

        const custWith = withManagedBuiltInToolHint(baseCustomizeWith, ["view", "grep"], noteText);
        assert.equal(
            custWith.sections.custom_instructions.content,
            `Custom\n\n${expectedToolHint}\n\n${expectedBlock}`,
        );

        const custWithout = withManagedBuiltInToolHint(baseCustomizeWithout, ["view", "grep"], noteText);
        assert.equal(
            custWithout.sections.custom_instructions.content,
            `${expectedToolHint}\n\n${expectedBlock}`,
        );

        const fromUndef = withManagedBuiltInToolHint(undefined, ["view", "grep"], noteText);
        assert.deepEqual(fromUndef, {
            mode: "append",
            content: `${expectedToolHint}\n\n${expectedBlock}`,
        });

        // Present even when no file/search built-ins are admitted (e.g. bash-only sandbox)
        const bashOnly = withManagedBuiltInToolHint(baseAppend, ["bash"], noteText);
        assert.equal(bashOnly.content, `Base prompt\n\n${expectedBlock}`);
    });

    it("SessionManager injects pinned profile agentInstructions for managed sessions (create and resume) and never for Worker sessions", async () => {
        const provider = {
            id: "unit-prov",
            async listProfiles() { return []; },
            async acquire() { throw new Error("unused"); },
            async releaseSession() {}, async stop() {}, async release() {},
        };
        const providers = new ToolsSandboxProviderRegistry();
        providers.register(provider);
        const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();

        const pinnedWithNotes = buildToolsSandboxProfileSnapshot(
            makeProfile({
                revision: "r1",
                agentInstructions: "Token file available at /run/secrets/token; proxy only.",
            }),
            { tools: ["bash", "view", "grep"], supportsScripts: false },
        );
        const pinnedWithoutNotes = buildToolsSandboxProfileSnapshot(
            makeProfile({ revision: "r1" }),
            { tools: ["bash", "view", "grep"], supportsScripts: false },
        );

        authority.registerDedicatedSandbox({
            sandboxId: "sb-with-notes",
            ownerId: "dev:alice",
            providerId: "unit-prov",
            profileId: "profile-notes",
            profileRevision: "r1",
            profileSnapshot: pinnedWithNotes,
            workspaceRef: "ws:1",
            workspaceRevision: "wrev-1",
        });
        authority.registerDedicatedSandbox({
            sandboxId: "sb-no-notes",
            ownerId: "dev:alice",
            providerId: "unit-prov",
            profileId: "profile-notes",
            profileRevision: "r1",
            profileSnapshot: pinnedWithoutNotes,
            workspaceRef: "ws:2",
            workspaceRevision: "wrev-1",
        });
        authority.bindSession({
            sessionId: "sess-managed-notes",
            lifetimeId: "life-1",
            kind: "dedicated",
            sandboxId: "sb-with-notes",
        });
        authority.bindSession({
            sessionId: "sess-managed-plain",
            lifetimeId: "life-2",
            kind: "dedicated",
            sandboxId: "sb-no-notes",
        });
        authority.bindSession({
            sessionId: "sess-worker",
            lifetimeId: "life-3",
            kind: "null",
            sandboxId: null,
        });

        const captured = [];
        const sessionStateDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-agent-instructions-unit-"));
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
                workspaceRef: binding.workspaceRef ?? "ws:default",
                revision: "wrev-1",
                folders: [{ name: "work", sourceRef: "src:1", checkoutRef: "chk:1", readOnly: false, required: true }],
                workingDirectory: { folder: "work", relativePath: "" },
            }),
            resolveSessionOpenCapabilities: async () => ({
                capabilities: {
                    tools: ["bash", "view", "grep"],
                    builtInTools: [
                        { name: "bash", inputSchema: { type: "object", properties: {} } },
                        { name: "view", inputSchema: { type: "object", properties: {} } },
                        { name: "grep", inputSchema: { type: "object", properties: {} } },
                    ],
                    mcpServers: [],
                    supportsScripts: false,
                },
            }),
        });

        const makeFakeCopilotSession = (cfg) => ({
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
        });
        manager._getClient = async () => ({});
        manager._listWorkerCliBuiltInNames = async () => ["bash", "view", "grep"];
        manager._createCopilotSession = async (_client, cfg) => {
            fs.mkdirSync(path.join(sessionStateDir, cfg.sessionId), { recursive: true });
            captured.push({ op: "create", sessionId: cfg.sessionId, systemMessage: cfg.systemMessage });
            return makeFakeCopilotSession(cfg);
        };
        manager._resumeCopilotSession = async (_client, sid, cfg) => {
            captured.push({ op: "resume", sessionId: sid, systemMessage: cfg.systemMessage });
            return makeFakeCopilotSession(cfg);
        };

        const baseOpts = { systemMessage: { mode: "append", content: "Session base" } };
        const getSystemMessageText = (sm) => (
            sm?.mode === "customize"
                ? sm.sections?.custom_instructions?.content
                : sm?.content
        );

        try {
            // 1. Managed session with agentInstructions at create (turn 0)
            await manager.getOrCreate("sess-managed-notes", baseOpts, { turnIndex: 0 });
            const createManaged = captured.at(-1);
            assert.equal(createManaged.op, "create");
            assert.match(
                getSystemMessageText(createManaged.systemMessage),
                /Sandbox notes from the operator for this sandbox profile:\nToken file available at \/run\/secrets\/token; proxy only\./,
            );

            // 2. Managed session rebinds on repinned snapshot change (resume)
            const sbRow = await authority.getToolsSandbox("sb-with-notes");
            authority._sandboxes.set("sb-with-notes", {
                ...sbRow,
                profileRevision: "r2",
                profileSnapshot: buildToolsSandboxProfileSnapshot(
                    makeProfile({ revision: "r2", agentInstructions: "Revision 2 notes: offline mode." }),
                    { tools: ["bash", "view", "grep"], supportsScripts: false },
                ),
            });
            await manager.getOrCreate("sess-managed-notes", baseOpts, { turnIndex: 1 });
            const resumeManaged = captured.at(-1);
            assert.equal(resumeManaged.op, "resume");
            assert.equal(resumeManaged.sessionId, "sess-managed-notes");
            assert.match(
                getSystemMessageText(resumeManaged.systemMessage),
                /Sandbox notes from the operator for this sandbox profile:\nRevision 2 notes: offline mode\./,
            );
            assert.doesNotMatch(getSystemMessageText(resumeManaged.systemMessage), /Token file available/);

            // 3. Managed session without agentInstructions has no operator notes block
            await manager.getOrCreate("sess-managed-plain", baseOpts, { turnIndex: 0 });
            const plainManaged = captured.at(-1);
            assert.doesNotMatch(
                getSystemMessageText(plainManaged.systemMessage),
                /Sandbox notes from the operator for this sandbox profile:/,
            );
            assert.match(getSystemMessageText(plainManaged.systemMessage), /For files and search, use the tools offered here/);

            // 4. Worker ({ kind: "null" }) session never gets managed hints or operator notes
            await manager.getOrCreate("sess-worker", baseOpts, { turnIndex: 0 });
            const workerCreate = captured.at(-1);
            assert.doesNotMatch(
                getSystemMessageText(workerCreate.systemMessage),
                /Sandbox notes from the operator for this sandbox profile:/,
            );
            assert.doesNotMatch(getSystemMessageText(workerCreate.systemMessage), /For files and search, use the tools offered here/);
        } finally {
            fs.rmSync(sessionStateDir, { recursive: true, force: true });
        }
    });

    it("omits agentInstructions from public profile list and sandbox detail projections across Worker, managed, and MCP tool paths", async () => {
        const DISTINCTIVE_NOTE = "UNIQUE-OPERATOR-NOTE-99142: proxy-only via 10.0.0.2; token at /run/secrets/id";
        const provider = {
            id: "pub-prov",
            async listProfiles() {
                return [
                    makeProfile({
                        profileId: "profile-secret-notes",
                        revision: "r2",
                        agentInstructions: DISTINCTIVE_NOTE,
                    }),
                ];
            },
            async acquire() { throw new Error("unused"); },
            async releaseSession() {}, async stop() {}, async release() {},
        };
        const providers = new ToolsSandboxProviderRegistry();
        providers.register(provider);

        // Internal provider registry still keeps validated agentInstructions for pinning
        const internalProfiles = await providers.listProfiles();
        assert.equal(internalProfiles[0].profile.agentInstructions, DISTINCTIVE_NOTE);

        const ANA = {
            provider: "entra",
            subject: "ana-subj-1",
            displayName: "Ana",
            isAdmin: false,
            adminScope: "unrestricted",
            roles: ["user"],
        };
        const mgmtStore = new InMemoryToolsSandboxManagementStore();
        const reservedSnapshots = new Map();
        const origReserveShared = mgmtStore.reserveSharedToolsSandbox.bind(mgmtStore);
        mgmtStore.reserveSharedToolsSandbox = async (req) => {
            const res = await origReserveShared(req);
            reservedSnapshots.set(res.sandbox.sandboxId, req.profileSnapshot ?? null);
            return res;
        };
        const fakeWorkspaceProvider = {
            async ensureAttached() { return { ok: true, path: "/unused", revision: 1 }; },
            async describeForSandbox({ target }) {
                return {
                    ok: true,
                    workspace: {
                        workspaceRef: `ws-${target.sandboxId}`,
                        revision: "ws-rev-1",
                        folders: [{ name: "work", sourceRef: "src:1", checkoutRef: "chk:1", readOnly: false, required: true }],
                        workingDirectory: { folder: "work", relativePath: "" },
                    },
                };
            },
            async retainForSandbox({ sandboxId }) {
                return {
                    ok: true,
                    workspaceRef: `ws-${sandboxId}`,
                    workspace: {
                        workspaceRef: `ws-${sandboxId}`,
                        revision: "ws-rev-1",
                        folders: [{ name: "work", sourceRef: "src:1", checkoutRef: "chk:1", readOnly: false, required: true }],
                        workingDirectory: { folder: "work", relativePath: "" },
                    },
                };
            },
            async releaseSandbox() { return { ok: true }; },
        };

        const service = new ToolsSandboxManagementService({
            store: mgmtStore,
            providerRegistry: providers,
            workspaceProvider: fakeWorkspaceProvider,
        });

        const created = await service.createToolsSandbox(ANA, {
            name: "shared-box",
            profileId: "profile-secret-notes",
            workspace: { root: "work" },
            idempotencyKey: "idem-pub-1",
        });

        // 1. Direct management service projections omit agentInstructions
        const listed = await service.listToolsSandboxProfiles(ANA);
        assert.equal(listed.profiles.length, 1);
        assert.equal(Object.hasOwn(listed.profiles[0], "agentInstructions"), false);
        assert.equal(JSON.stringify(listed).includes("agentInstructions"), false);
        assert.equal(JSON.stringify(listed).includes(DISTINCTIVE_NOTE), false);

        const detail = await service.getToolsSandbox(ANA, { sandboxId: created.sandboxId });
        assert.ok(detail.profile);
        assert.equal(Object.hasOwn(detail.profile, "agentInstructions"), false);
        assert.equal(JSON.stringify(detail).includes("agentInstructions"), false);
        assert.equal(JSON.stringify(detail).includes(DISTINCTIVE_NOTE), false);

        // Stored sandbox snapshot still preserves agentInstructions internally
        assert.equal(reservedSnapshots.get(created.sandboxId)?.agentInstructions, DISTINCTIVE_NOTE);

        // 2. Shared runToolsSandboxOperation (agent tools & MCP) strips defensively even against raw custom targets
        const listSpec = TOOLS_SANDBOX_OPERATION_SPECS.find((s) => s.operation === "listToolsSandboxProfiles");
        const detailSpec = TOOLS_SANDBOX_OPERATION_SPECS.find((s) => s.operation === "getToolsSandbox");
        const rawTarget = {
            async listToolsSandboxProfiles() {
                return {
                    profiles: [makeProfile({ profileId: "profile-secret-notes", agentInstructions: DISTINCTIVE_NOTE })],
                    defaults: listed.defaults,
                };
            },
            async getToolsSandbox() {
                return {
                    ...detail,
                    profile: makeProfile({ profileId: "profile-secret-notes", agentInstructions: DISTINCTIVE_NOTE }),
                };
            },
        };
        const mcpList = await runToolsSandboxOperation(rawTarget, listSpec, ANA, {});
        assert.equal(JSON.stringify(mcpList).includes("agentInstructions"), false);
        assert.equal(JSON.stringify(mcpList).includes(DISTINCTIVE_NOTE), false);
        const mcpDetail = await runToolsSandboxOperation(rawTarget, detailSpec, ANA, { sandboxId: created.sandboxId });
        assert.equal(JSON.stringify(mcpDetail).includes("agentInstructions"), false);
        assert.equal(JSON.stringify(mcpDetail).includes(DISTINCTIVE_NOTE), false);
        assert.equal(Object.hasOwn(toPublicToolsSandboxProfile(makeProfile({ agentInstructions: DISTINCTIVE_NOTE })), "agentInstructions"), false);

        // 3. Real Worker and managed SessionManager sessions calling their registered sandbox tools
        const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();
        const pinnedSnap = buildToolsSandboxProfileSnapshot(
            makeProfile({ profileId: "profile-secret-notes", revision: "r1", agentInstructions: "PINNED-OWN-NOTE-11111" }),
            { tools: ["bash", "view", "grep"], supportsScripts: false },
        );
        authority.registerDedicatedSandbox({
            sandboxId: "sb-managed-tool-test",
            ownerId: "entra:ana-subj-1",
            providerId: "pub-prov",
            profileId: "profile-secret-notes",
            profileRevision: "r1",
            profileSnapshot: pinnedSnap,
            workspaceRef: "ws:1",
            workspaceRevision: "wrev-1",
        });
        authority.bindSession({
            sessionId: "sess-worker-tools",
            lifetimeId: "life-w",
            kind: "null",
            sandboxId: null,
        });
        authority.bindSession({
            sessionId: "sess-managed-tools",
            lifetimeId: "life-m",
            kind: "dedicated",
            sandboxId: "sb-managed-tool-test",
        });

        const fakeCatalog = {
            getSession: async (sid) => ({
                sessionId: sid,
                rootSessionId: sid,
                state: "active",
                isSystem: false,
                owner: { provider: ANA.provider, subject: ANA.subject, displayName: ANA.displayName },
                toolsSandboxKind: sid === "sess-managed-tools" ? "dedicated" : "null",
            }),
            getSessionCapabilities: async () => ({ revision: 0, selections: [] }),
            getToolsSandbox: (id) => mgmtStore.getToolsSandbox(id),
            listToolsSandboxes: (req) => mgmtStore.listToolsSandboxes(req),
            listToolsSandboxMembers: (id) => mgmtStore.listToolsSandboxMembers(id),
            listToolsSandboxOpenCalls: (id) => mgmtStore.listToolsSandboxOpenCalls(id),
            listToolsSandboxPendingCleanup: (id) => mgmtStore.listToolsSandboxCleanup(id),
            getToolsSandboxDefault: (req) => mgmtStore.getToolsSandboxDefault(req),
            isToolsSandboxEnabled: () => mgmtStore.isToolsSandboxEnabled(),
            getSessionSandboxBinding: (sid) => mgmtStore.getSessionSandboxBinding(sid),
            recordEvents: async () => {},
        };

        const sessionStateDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-agent-instructions-pub-"));
        const manager = new SessionManager(undefined, null, {}, sessionStateDir);
        manager.setSessionCatalog(fakeCatalog);
        manager.setFactStore({
            readFacts: async () => [],
            storeFact: async () => ({ stored: true }),
            deleteFact: async () => ({ deleted: true }),
        });
        manager.setToolsSandboxExtensions(providers);
        manager.setFeatureFlagCache(await toolSandboxesOn());
        manager.setToolsSandboxRuntime({
            providers,
            authority,
            journal,
            writerLeases,
            describeWorkspace: async () => ({
                workspaceRef: "ws:1",
                revision: "wrev-1",
                folders: [{ name: "work", sourceRef: "src:1", checkoutRef: "chk:1", readOnly: false, required: true }],
                workingDirectory: { folder: "work", relativePath: "" },
            }),
            resolveSessionOpenCapabilities: async () => ({
                capabilities: {
                    tools: ["bash", "view", "grep"],
                    builtInTools: [
                        { name: "bash", inputSchema: { type: "object", properties: {} } },
                        { name: "view", inputSchema: { type: "object", properties: {} } },
                        { name: "grep", inputSchema: { type: "object", properties: {} } },
                    ],
                    mcpServers: [],
                    supportsScripts: false,
                },
            }),
        });

        const toolsBySession = new Map();
        const makeFakeCopilotSession = (cfg) => ({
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
        });
        manager._getClient = async () => ({});
        manager._listWorkerCliBuiltInNames = async () => ["bash", "view", "grep"];
        manager._createCopilotSession = async (_client, cfg) => {
            fs.mkdirSync(path.join(sessionStateDir, cfg.sessionId), { recursive: true });
            const defs = Array.isArray(cfg.tools) ? cfg.tools : (cfg.tools?.definitions ?? []);
            toolsBySession.set(cfg.sessionId, new Map(defs.map((t) => [t.name, t])));
            return makeFakeCopilotSession(cfg);
        };

        try {
            await manager.getOrCreate("sess-worker-tools", { agentIdentity: "agent-manager", systemMessage: { mode: "append", content: "Worker" } }, { turnIndex: 0 });
            await manager.getOrCreate("sess-managed-tools", { agentIdentity: "agent-manager", systemMessage: { mode: "append", content: "Managed" } }, { turnIndex: 0 });

            for (const sid of ["sess-worker-tools", "sess-managed-tools"]) {
                const sessionTools = toolsBySession.get(sid);
                assert.ok(sessionTools, `tools must be registered for ${sid}`);
                const listTool = sessionTools.get("list_tools_sandbox_profiles");
                const detailTool = sessionTools.get("get_tools_sandbox");
                assert.ok(listTool, `list_tools_sandbox_profiles must be offered to ${sid}`);
                assert.ok(detailTool, `get_tools_sandbox must be offered to ${sid}`);

                const listJson = await listTool.handler({});
                assert.equal(typeof listJson, "string");
                assert.equal(listJson.includes("agentInstructions"), false, `${sid} profile list must not include key`);
                assert.equal(listJson.includes(DISTINCTIVE_NOTE), false, `${sid} profile list must not include note text`);
                const parsedList = JSON.parse(listJson);
                assert.equal(parsedList.profiles[0].profileId, "profile-secret-notes");

                const detailJson = await detailTool.handler({ sandboxId: created.sandboxId });
                assert.equal(typeof detailJson, "string");
                assert.equal(detailJson.includes("agentInstructions"), false, `${sid} sandbox detail must not include key`);
                assert.equal(detailJson.includes(DISTINCTIVE_NOTE), false, `${sid} sandbox detail must not include note text`);
                const parsedDetail = JSON.parse(detailJson);
                assert.equal(parsedDetail.profile.profileId, "profile-secret-notes");
            }
        } finally {
            fs.rmSync(sessionStateDir, { recursive: true, force: true });
        }
    });

    it("excludes agentInstructions from managed Workflow script tool sessions (prompt and fingerprint) while keeping conversational Workflow agent sessions eligible", async () => {
        const SCRIPT_NOTE_A = "UNIQUE-SCRIPT-NOTE-77419: do not inject into workflow script tool sessions";
        const SCRIPT_NOTE_B = "DIFFERENT-SCRIPT-NOTE-88520: changing note must not change script fingerprint";
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ps-wf-script-notes-"));
        const root = path.join(tmp, "root");
        const homeDir = path.join(root, "users", "alice");
        fs.mkdirSync(homeDir, { recursive: true });

        const modelProviders = new ModelProviderRegistry({
            defaultModel: "fixture:gpt-5.6-terra",
            providers: [{
                id: "fixture",
                type: "openai",
                baseUrl: "http://127.0.0.1:1/v1",
                apiKey: "k",
                models: [{ name: "gpt-5.6-terra" }],
            }],
        });

        let currentSnapshot = buildToolsSandboxProfileSnapshot(
            makeProfile({ profileId: "default", revision: "rev-1", agentInstructions: SCRIPT_NOTE_A }),
            { tools: ["bash"], supportsScripts: false },
        );

        const providers = new ToolsSandboxProviderRegistry();
        providers.register({
            id: "fake-sbx",
            async listProfiles() {
                return [makeProfile({ profileId: "default", revision: "rev-1", agentInstructions: SCRIPT_NOTE_A })];
            },
            async acquire() { throw new Error("unused"); },
            async releaseSession() {}, async stop() {}, async release() {},
        });

        const wfSidA = "wf-script-managed-a";
        const wfSidB = "wf-script-managed-b";
        const wfAgentChildSid = "wf-agent-child-managed";
        const fakeCatalog = {
            getSession: async (id) => ({
                sessionId: id,
                rootSessionId: "parent-ded",
                state: "active",
                isSystem: false,
                owner: { provider: "aad", subject: "alice", email: "alice@dev.local" },
                ownerProvider: "aad",
                ownerSubject: "alice",
                ownerEmail: "alice@dev.local",
                toolsSandboxKind: "dedicated",
                model: "fixture:gpt-5.6-terra",
            }),
            getSessionCapabilities: async () => ({ revision: 0, selections: [] }),
            requireSessionSandboxBinding: async (sid) => ({
                sessionId: sid,
                lifetimeId: `life-${sid}`,
                kind: "dedicated",
                sandboxId: "sbx-wf",
                membershipState: "active",
                selection: { kind: "dedicated", profileId: "default" },
            }),
            getSessionSandboxBinding: async (sid) => ({
                sessionId: sid,
                lifetimeId: `life-${sid}`,
                kind: "dedicated",
                sandboxId: "sbx-wf",
                membershipState: "active",
                selection: { kind: "dedicated", profileId: "default" },
            }),
            getToolsSandbox: async () => ({
                sandboxId: "sbx-wf",
                allocationId: "alloc-wf",
                providerId: "fake-sbx",
                profileId: "default",
                profileRevision: currentSnapshot.revision,
                profileSnapshot: currentSnapshot,
                ownerId: "aad:alice",
                lifetime: "dedicated",
                workspaceRef: "wsref:wf",
                workspaceRevision: "wrev-1",
            }),
            recordEvents: async () => {},
        };

        const sm = new SessionManager(null, null, { modelProviders }, path.join(tmp, "session-state"));
        sm.setWorkspaceProvider({
            listRoots: async () => [{ name: "home", path: root }],
            ensureAttached: async () => ({ ok: true, path: homeDir, adopt: { instructions: false, folder: true } }),
        }, "w-wf-script-notes");
        sm.setSessionCatalog(fakeCatalog);
        sm.setFactStore({
            readFacts: async () => ({ count: 0, facts: [] }),
            storeFact: async () => ({ stored: true }),
            deleteFact: async () => ({ deleted: true }),
        });
        sm.setToolsSandboxRuntime({
            providers,
            dispatcher: {
                invoke: async () => ({ ok: true, output: "ok" }),
                readOutput: async () => ({ text: "", eof: true }),
                cancelCall: async () => ({ cancelled: true }),
            },
            authority: fakeCatalog,
            describeWorkspace: async () => ({
                workspaceRef: "wsref:wf",
                revision: "wrev-1",
                folders: [{ name: "home", sourceRef: "src:home", checkoutRef: null, readOnly: false, required: true }],
                workingDirectory: { folder: "home", relativePath: "" },
            }),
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

        const capturedBySession = new Map();
        sm.ensureClient = async () => ({
            createSession: async (cfg) => {
                capturedBySession.set(cfg.sessionId, cfg.systemMessage);
                fs.mkdirSync(path.join(sm.getSessionStateDir(), cfg.sessionId), { recursive: true });
                const defs = Array.isArray(cfg.tools) ? cfg.tools : (cfg.tools?.definitions ?? []);
                const available = cfg.availableTools ?? cfg.tools?.availableTools;
                const availableSet = Array.isArray(available)
                    ? new Set(available.map((n) => (n.startsWith("custom:") ? n.slice("custom:".length) : n)))
                    : null;
                const excluded = new Set(cfg.excludedTools ?? cfg.tools?.excludedTools ?? []);
                return {
                    on: () => {},
                    disconnect: async () => {},
                    registerTools: () => {},
                    rpc: {
                        tasks: { list: async () => ({ tasks: [] }) },
                        tools: {
                            initializeAndValidate: async () => ({ ok: true }),
                            getCurrentMetadata: async () => ({
                                tools: defs
                                    .filter((t) => t?.name
                                        && (!availableSet || availableSet.has(t.name))
                                        && !excluded.has(t.name)
                                        && !excluded.has(`custom:${t.name}`))
                                    .map((t) => ({ name: t.name, parameters: t.parameters ?? { type: "object", properties: {} } })),
                            }),
                        },
                    },
                };
            },
            resumeSession: async () => { throw new Error("unused"); },
            deleteSession: async () => {},
            stop: async () => {},
        });
        sm.authorizeWorkflowTools = async () => {};

        const binding = {
            parentSessionId: "parent-ded",
            config: { model: "fixture:gpt-5.6-terra" },
            workspace: {
                workspace: { schema: 1, root: "home", folder: "users/alice" },
                defaults: null,
            },
            tools: [{ name: "bash", namespacedName: "bash" }],
            excludedTools: [],
            capabilities: { revision: 0, selections: [] },
        };

        try {
            // 1. Real Workflow script tool session setup path with inherited managed profile carrying SCRIPT_NOTE_A
            const openedA = await sm.setUpWorkflowToolSession(wfSidA, binding, 1, { id: "lease-a" });
            assert.ok(openedA.managed);
            const scriptSysA = JSON.stringify(capturedBySession.get(wfSidA) ?? "");
            assert.equal(scriptSysA.includes("Sandbox notes from the operator"), false);
            assert.equal(scriptSysA.includes(SCRIPT_NOTE_A), false);
            const fpA = sm.sessionBindingFingerprints.get(wfSidA);
            assert.equal(typeof fpA, "string");

            // 2. Changing agentInstructions on the pinned snapshot does not alter the script session fingerprint (managedInstructionHash)
            currentSnapshot = buildToolsSandboxProfileSnapshot(
                makeProfile({ profileId: "default", revision: "rev-1", agentInstructions: SCRIPT_NOTE_B }),
                { tools: ["bash"], supportsScripts: false },
            );
            const openedB = await sm.setUpWorkflowToolSession(wfSidB, binding, 1, { id: "lease-b" });
            assert.ok(openedB.managed);
            const scriptSysB = JSON.stringify(capturedBySession.get(wfSidB) ?? "");
            assert.equal(scriptSysB.includes("Sandbox notes from the operator"), false);
            assert.equal(scriptSysB.includes(SCRIPT_NOTE_B), false);
            const fpB = sm.sessionBindingFingerprints.get(wfSidB);
            assert.equal(fpB, fpA, "script tool session binding fingerprint must not depend on agentInstructions");

            // 3. Conversational Workflow agent session (workflowAgentChild: true, no options.workflowTools) still receives the notes
            await sm.getOrCreate(
                wfAgentChildSid,
                {
                    model: "fixture:gpt-5.6-terra",
                    workflowAgentChild: true,
                    systemMessage: { mode: "append", content: "Workflow agent base" },
                },
                { turnIndex: 0 },
            );
            const agentChildSys = JSON.stringify(capturedBySession.get(wfAgentChildSid) ?? "");
            assert.equal(agentChildSys.includes("Sandbox notes from the operator for this sandbox profile:"), true);
            assert.equal(agentChildSys.includes(SCRIPT_NOTE_B), true);
        } finally {
            for (const id of [...sm.sessions.keys()]) {
                await sm.dropWarmSession(id).catch(() => {});
            }
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("falls back to the current validated profile on turn 1 when a Dedicated sandbox has no profileSnapshot yet, without extra listProfiles calls, admission-cache mutation, rebind churn, or cross-profile/worker/script leaks", async () => {
        const FIRST_TURN_NOTE_RAW = "  First-turn operator note: run az-helper for Azure identity.  ";
        const FIRST_TURN_NOTE = "First-turn operator note: run az-helper for Azure identity.";
        const R2_NOTE = "R2-DIFFERENT-REVISION-NOTE-33101: must not appear for r1 row.";
        const OTHER_PROFILE_NOTE = "OTHER-PROFILE-NOTE-44112: must not leak across profileId.";
        const OTHER_PROVIDER_NOTE = "OTHER-PROVIDER-NOTE-55223: must not leak across providerId.";
        const FLAKY_NOTE = "FLAKY-NOTE-66334: present at open, unavailable at first mint.";

        let provAListCalls = 0;
        const provA = {
            id: "prov-a",
            async listProfiles() {
                provAListCalls += 1;
                return [
                    makeProfile({
                        profileId: "profile-ded",
                        revision: "r1",
                        agentInstructions: FIRST_TURN_NOTE_RAW,
                    }),
                    makeProfile({
                        profileId: "profile-bumped",
                        revision: "r2",
                        agentInstructions: R2_NOTE,
                    }),
                    makeProfile({
                        profileId: "profile-plain",
                        revision: "r1",
                    }),
                    makeProfile({
                        profileId: "profile-other",
                        revision: "r1",
                        agentInstructions: OTHER_PROFILE_NOTE,
                    }),
                ];
            },
            async acquire({ catalog }) {
                return {
                    kind: "managed",
                    startId: "start-first-mint-1",
                    workspaceRevision: "wrev-1",
                    catalogDigest: catalog.digest,
                    sandbox: {
                        invoke: async (call) => ({
                            callId: call.callId,
                            ref: call.ref,
                            result: "ok",
                            exitCode: 0,
                            jobTreeState: "exited",
                        }),
                        lookup: async () => ({ status: "notStarted" }),
                        cancel: async () => {},
                        readOutput: async () => new Uint8Array(),
                    },
                };
            },
            async releaseSession() {}, async stop() {}, async release() {},
        };
        const provB = {
            id: "prov-b",
            async listProfiles() {
                return [
                    makeProfile({
                        profileId: "profile-plain",
                        revision: "r1",
                        agentInstructions: OTHER_PROVIDER_NOTE,
                    }),
                ];
            },
            async acquire() { throw new Error("unused"); },
            async releaseSession() {}, async stop() {}, async release() {},
        };

        // Provider whose profile becomes unavailable between session open and first allocation mint
        let flakyAvailable = true;
        let flakyListCalls = 0;
        const provFlaky = {
            id: "prov-flaky",
            async listProfiles() {
                flakyListCalls += 1;
                return [
                    makeProfile({
                        profileId: "profile-flaky",
                        revision: "r1",
                        available: flakyAvailable,
                        agentInstructions: FLAKY_NOTE,
                    }),
                ];
            },
            async acquire() { throw new Error("must not acquire unavailable profile"); },
            async releaseSession() {}, async stop() {}, async release() {},
        };

        // Provider with custom getExecutorCapabilities for a running allocation with a legacy null snapshot
        let runningProvListCalls = 0;
        const provRunning = {
            id: "prov-running",
            async listProfiles() {
                runningProvListCalls += 1;
                return [
                    makeProfile({
                        profileId: "profile-running",
                        revision: "r1",
                        agentInstructions: "RUNNING-LEGACY-NOTE-77445: must not trigger listProfiles",
                    }),
                ];
            },
            async getExecutorCapabilities() {
                return { tools: ["bash", "view", "grep"], mcpServers: [], supportsScripts: false };
            },
            async acquire() { throw new Error("unused"); },
            async releaseSession() {}, async stop() {}, async release() {},
        };

        const providers = new ToolsSandboxProviderRegistry();
        providers.register(provA);
        providers.register(provB);
        providers.register(provFlaky);
        providers.register(provRunning);

        const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();

        // 1. Brand-new Dedicated sandbox with profileSnapshot: null at matching revision r1
        authority.registerDedicatedSandbox({
            sandboxId: "sb-null-match",
            ownerId: "dev:alice",
            providerId: "prov-a",
            profileId: "profile-ded",
            profileRevision: "r1",
            profileSnapshot: null,
            workspaceRef: "ws:1",
            workspaceRevision: "wrev-1",
        });
        // 2. Brand-new Dedicated sandbox whose open listing has revision r2 (mismatch vs row's r1)
        authority.registerDedicatedSandbox({
            sandboxId: "sb-null-rev-mismatch",
            ownerId: "dev:alice",
            providerId: "prov-a",
            profileId: "profile-bumped",
            profileRevision: "r1",
            profileSnapshot: null,
            workspaceRef: "ws:2",
            workspaceRevision: "wrev-1",
        });
        // 3. Brand-new Dedicated sandbox whose open listing lacks its profileId
        authority.registerDedicatedSandbox({
            sandboxId: "sb-null-missing",
            ownerId: "dev:alice",
            providerId: "prov-a",
            profileId: "profile-absent",
            profileRevision: "r1",
            profileSnapshot: null,
            workspaceRef: "ws:3",
            workspaceRevision: "wrev-1",
        });
        // 4. Brand-new Dedicated sandbox bound to profile-plain on prov-a (notes exist on prov-a/profile-other and prov-b/profile-plain)
        authority.registerDedicatedSandbox({
            sandboxId: "sb-null-plain",
            ownerId: "dev:alice",
            providerId: "prov-a",
            profileId: "profile-plain",
            profileRevision: "r1",
            profileSnapshot: null,
            workspaceRef: "ws:4",
            workspaceRevision: "wrev-1",
        });
        // 5. Dedicated sandbox whose profileSnapshot is already populated (without notes) — pinned snapshot wins
        authority.registerDedicatedSandbox({
            sandboxId: "sb-pinned-empty",
            ownerId: "dev:alice",
            providerId: "prov-a",
            profileId: "profile-ded",
            profileRevision: "r1",
            profileSnapshot: buildToolsSandboxProfileSnapshot(
                makeProfile({ profileId: "profile-ded", revision: "r1" }),
                { tools: ["bash", "view", "grep"], supportsScripts: false },
            ),
            workspaceRef: "ws:5",
            workspaceRevision: "wrev-1",
        });
        // 6. Brand-new Dedicated sandbox whose profile turns unavailable between open and first mint
        authority.registerDedicatedSandbox({
            sandboxId: "sb-flaky-mint",
            ownerId: "dev:alice",
            providerId: "prov-flaky",
            profileId: "profile-flaky",
            profileRevision: "r1",
            profileSnapshot: null,
            workspaceRef: "ws:6",
            workspaceRevision: "wrev-1",
        });
        // 7. Running Dedicated allocation with legacy null profileSnapshot and custom getExecutorCapabilities
        authority.registerDedicatedSandbox({
            sandboxId: "sb-running-null",
            ownerId: "dev:alice",
            providerId: "prov-running",
            profileId: "profile-running",
            profileRevision: "r1",
            profileSnapshot: null,
            workspaceRef: "ws:7",
            workspaceRevision: "wrev-1",
        });
        authority._sandboxes.set("sb-running-null", {
            ...(await authority.getToolsSandbox("sb-running-null")),
            allocationId: "alloc-running-legacy",
            computeState: "running",
        });

        authority.bindSession({ sessionId: "sess-null-match", lifetimeId: "life-1", kind: "dedicated", sandboxId: "sb-null-match" });
        authority.bindSession({ sessionId: "sess-null-rev-mismatch", lifetimeId: "life-2", kind: "dedicated", sandboxId: "sb-null-rev-mismatch" });
        authority.bindSession({ sessionId: "sess-null-missing", lifetimeId: "life-3", kind: "dedicated", sandboxId: "sb-null-missing" });
        authority.bindSession({ sessionId: "sess-null-plain", lifetimeId: "life-4", kind: "dedicated", sandboxId: "sb-null-plain" });
        authority.bindSession({ sessionId: "sess-pinned-empty", lifetimeId: "life-5", kind: "dedicated", sandboxId: "sb-pinned-empty" });
        authority.bindSession({ sessionId: "sess-flaky-mint", lifetimeId: "life-6", kind: "dedicated", sandboxId: "sb-flaky-mint" });
        authority.bindSession({ sessionId: "sess-running-null", lifetimeId: "life-7", kind: "dedicated", sandboxId: "sb-running-null" });
        authority.bindSession({ sessionId: "sess-worker-null", lifetimeId: "life-8", kind: "null", sandboxId: null });

        const captured = [];
        const sessionStateDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-agent-instructions-turn1-"));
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
                workspaceRef: binding.workspaceRef ?? "ws:default",
                revision: "wrev-1",
                folders: [{ name: "work", sourceRef: "src:1", checkoutRef: "chk:1", readOnly: false, required: true }],
                workingDirectory: { folder: "work", relativePath: "" },
            }),
            resolveSessionOpenCapabilities: async (_sid, binding) => {
                // Synthetic open listings for mismatch/missing cases so we verify the read-side selector directly
                if (binding.sandboxId === "sb-null-rev-mismatch") {
                    return {
                        capabilities: { tools: ["bash", "view", "grep"], mcpServers: [], supportsScripts: false },
                        listedProfiles: {
                            providerId: "prov-a",
                            profiles: [makeProfile({ profileId: "profile-bumped", revision: "r2", agentInstructions: R2_NOTE })],
                        },
                    };
                }
                if (binding.sandboxId === "sb-null-missing") {
                    return {
                        capabilities: { tools: ["bash", "view", "grep"], mcpServers: [], supportsScripts: false },
                        listedProfiles: {
                            providerId: "prov-a",
                            profiles: [makeProfile({ profileId: "profile-other", revision: "r1", agentInstructions: OTHER_PROFILE_NOTE })],
                        },
                    };
                }
                // Production worker.ts path for all other cases
                const p = providers.get(binding.providerId);
                return await resolveToolsSandboxSessionOpenCapabilities(p, binding);
            },
        });

        const makeFakeCopilotSession = (cfg) => ({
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
        });
        manager._getClient = async () => ({});
        manager._listWorkerCliBuiltInNames = async () => ["bash", "view", "grep"];
        manager._createCopilotSession = async (_client, cfg) => {
            fs.mkdirSync(path.join(sessionStateDir, cfg.sessionId), { recursive: true });
            captured.push({ op: "create", sessionId: cfg.sessionId, systemMessage: cfg.systemMessage });
            return makeFakeCopilotSession(cfg);
        };
        manager._resumeCopilotSession = async (_client, sid, cfg) => {
            captured.push({ op: "resume", sessionId: sid, systemMessage: cfg.systemMessage });
            return makeFakeCopilotSession(cfg);
        };

        const baseOpts = { systemMessage: { mode: "append", content: "Session base" } };
        const getSystemMessageText = (sm) => (
            sm?.mode === "customize"
                ? sm.sections?.custom_instructions?.content
                : sm?.content
        );

        try {
            // (1) Turn 1 of a brand-new Dedicated session with null profileSnapshot gets the trimmed note
            //     using ONLY the single listProfiles() call from resolveToolsSandboxSessionOpenCapabilities (matches base 8443e575e).
            provAListCalls = 0;
            await manager.getOrCreate("sess-null-match", baseOpts, { turnIndex: 0 });
            const turn1Create = captured.at(-1);
            assert.equal(turn1Create.op, "create");
            assert.equal(turn1Create.sessionId, "sess-null-match");
            assert.match(
                getSystemMessageText(turn1Create.systemMessage),
                new RegExp(`Sandbox notes from the operator for this sandbox profile:\\n${FIRST_TURN_NOTE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`),
            );
            assert.equal(provAListCalls, 1, "session open must perform exactly 1 listProfiles() call (same as base 8443e575e)");

            // (2) Actual first allocation mint via the real dispatcher fetches a fresh profile list (call #2,
            //     matching base 8443e575e — dispatcher cache was NOT seeded by session open), persists profileSnapshot,
            //     and turn 2 keeps the exact same bindingFingerprint / managedInstructionHash with zero rebind churn.
            const fpBeforeSnapshot = manager.sessionBindingFingerprints.get("sess-null-match");
            assert.equal(typeof fpBeforeSnapshot, "string");
            const capturedCountBeforeMint = captured.length;
            const managedCtx = manager.sessionManagedContexts.get("sess-null-match");
            assert.ok(managedCtx, "managed context must be populated after turn 1 open");
            const mintOutcome = await manager.toolsSandboxDispatcher.invoke({
                sessionId: "sess-null-match",
                role: "agent",
                callId: "call-first-mint-1",
                turnId: "turn-0",
                sourceCallId: "src-1",
                name: "bash",
                arguments: { command: "echo ok" },
                executionClass: "write",
                catalog: managedCtx.catalog,
                workspace: managedCtx.workspace,
                effectiveGrantsHash: "grants-first-mint",
            });
            assert.equal(mintOutcome.result, "ok");
            assert.equal(provAListCalls, 2, "first allocation mint must still perform its own fresh listProfiles() call (total 2, matching base 8443e575e)");
            const mintedSb = await authority.getToolsSandbox("sb-null-match");
            assert.ok(mintedSb.allocationId, "first mint must record allocationId");
            assert.equal(mintedSb.profileSnapshot?.agentInstructions, FIRST_TURN_NOTE);

            await manager.getOrCreate("sess-null-match", baseOpts, { turnIndex: 1 });
            assert.equal(
                manager.sessionBindingFingerprints.get("sess-null-match"),
                fpBeforeSnapshot,
                "managedInstructionHash and binding fingerprint must not change after real first mint pins the same notes",
            );
            assert.equal(
                captured.length,
                capturedCountBeforeMint,
                "session must not rebind after real first allocation mint pins the same notes",
            );

            // (3) Admission isolation: open succeeds with available profile (call #1), provider then marks it unavailable,
            //     and actual first mint fetches fresh listProfiles() (call #2) and refuses PROFILE_UNAVAILABLE.
            flakyListCalls = 0;
            flakyAvailable = true;
            await manager.getOrCreate("sess-flaky-mint", baseOpts, { turnIndex: 0 });
            const flakyCreate = captured.at(-1);
            assert.equal(getSystemMessageText(flakyCreate.systemMessage).includes(FLAKY_NOTE), true);
            assert.equal(flakyListCalls, 1);

            flakyAvailable = false;
            const flakyCtx = manager.sessionManagedContexts.get("sess-flaky-mint");
            await assert.rejects(
                () => manager.toolsSandboxDispatcher.invoke({
                    sessionId: "sess-flaky-mint",
                    role: "agent",
                    callId: "call-flaky-1",
                    turnId: "turn-0",
                    sourceCallId: "src-flaky-1",
                    name: "bash",
                    arguments: { command: "echo fail" },
                    executionClass: "write",
                    catalog: flakyCtx.catalog,
                    workspace: flakyCtx.workspace,
                    effectiveGrantsHash: "grants-flaky",
                }),
                (err) => isToolsSandboxProviderError(err) && err.code === "PROFILE_UNAVAILABLE",
            );
            assert.equal(flakyListCalls, 2, "first mint must read fresh profile list instead of any open-path listing");

            // (3b) Pure synchronous helper rejects null listing, wrong providerId, unavailable profile, and invalid notes
            assert.equal(
                resolveUnpinnedManagedProfileInstructions(
                    { providerId: "prov-a", profileId: "profile-ded", profileRevision: "r1", profileSnapshot: null },
                    null,
                ),
                null,
            );
            assert.equal(
                resolveUnpinnedManagedProfileInstructions(
                    { providerId: "prov-a", profileId: "profile-ded", profileRevision: "r1", profileSnapshot: null },
                    { providerId: "prov-b", profiles: [makeProfile({ profileId: "profile-ded", revision: "r1", agentInstructions: OTHER_PROVIDER_NOTE })] },
                ),
                null,
            );
            assert.equal(
                resolveUnpinnedManagedProfileInstructions(
                    { providerId: "prov-a", profileId: "profile-ded", profileRevision: "r1", profileSnapshot: null },
                    { providerId: "prov-a", profiles: [makeProfile({ profileId: "profile-ded", revision: "r1", available: false, agentInstructions: FIRST_TURN_NOTE })] },
                ),
                null,
            );
            assert.equal(
                resolveUnpinnedManagedProfileInstructions(
                    { providerId: "prov-a", profileId: "profile-ded", profileRevision: "r1", profileSnapshot: null },
                    { providerId: "prov-a", profiles: [makeProfile({ profileId: "profile-ded", revision: "r1", agentInstructions: "bad\u0000note" })] },
                ),
                null,
            );

            // (4) Running allocation with legacy null profileSnapshot and custom getExecutorCapabilities:
            //     zero listProfiles() calls and no note injected.
            runningProvListCalls = 0;
            await manager.getOrCreate("sess-running-null", baseOpts, { turnIndex: 0 });
            const runningNullCreate = captured.at(-1);
            assert.equal(runningProvListCalls, 0, "running allocation with custom getExecutorCapabilities must make zero listProfiles() calls");
            assert.doesNotMatch(
                getSystemMessageText(runningNullCreate.systemMessage),
                /Sandbox notes from the operator for this sandbox profile:/,
            );

            // (5) Revision mismatch: row pinned at r1 while open listing has r2 -> no note, no extra provider call
            const callsBeforeMismatch = provAListCalls;
            await manager.getOrCreate("sess-null-rev-mismatch", baseOpts, { turnIndex: 0 });
            const mismatchCreate = captured.at(-1);
            assert.equal(provAListCalls, callsBeforeMismatch, "revision mismatch must not trigger any extra listProfiles() call");
            assert.doesNotMatch(
                getSystemMessageText(mismatchCreate.systemMessage),
                /Sandbox notes from the operator for this sandbox profile:/,
            );
            assert.equal(getSystemMessageText(mismatchCreate.systemMessage).includes(R2_NOTE), false);

            // (6) Open listing lacks the bound profileId -> no note, no extra provider call
            const callsBeforeMissing = provAListCalls;
            await manager.getOrCreate("sess-null-missing", baseOpts, { turnIndex: 0 });
            const missingCreate = captured.at(-1);
            assert.equal(provAListCalls, callsBeforeMissing, "missing profile in open listing must not trigger any extra listProfiles() call");
            assert.doesNotMatch(
                getSystemMessageText(missingCreate.systemMessage),
                /Sandbox notes from the operator for this sandbox profile:/,
            );
            assert.equal(getSystemMessageText(missingCreate.systemMessage).includes(OTHER_PROFILE_NOTE), false);

            // (7) Different profileId on same provider and different providerId with same profileId never leak
            await manager.getOrCreate("sess-null-plain", baseOpts, { turnIndex: 0 });
            const plainCreate = captured.at(-1);
            assert.equal(plainCreate.sessionId, "sess-null-plain");
            assert.doesNotMatch(
                getSystemMessageText(plainCreate.systemMessage),
                /Sandbox notes from the operator for this sandbox profile:/,
            );
            assert.equal(getSystemMessageText(plainCreate.systemMessage).includes(OTHER_PROFILE_NOTE), false);
            assert.equal(getSystemMessageText(plainCreate.systemMessage).includes(OTHER_PROVIDER_NOTE), false);

            // (8) Existing non-null profileSnapshot without notes keeps pinned behavior (no fallback to open listing)
            await manager.getOrCreate("sess-pinned-empty", baseOpts, { turnIndex: 0 });
            const pinnedEmptyCreate = captured.at(-1);
            assert.equal(pinnedEmptyCreate.sessionId, "sess-pinned-empty");
            assert.doesNotMatch(
                getSystemMessageText(pinnedEmptyCreate.systemMessage),
                /Sandbox notes from the operator for this sandbox profile:/,
            );

            // (9) Worker ({ kind: "null" }) session never gets notes
            await manager.getOrCreate("sess-worker-null", baseOpts, { turnIndex: 0 });
            const workerCreate = captured.at(-1);
            assert.equal(workerCreate.sessionId, "sess-worker-null");
            assert.doesNotMatch(
                getSystemMessageText(workerCreate.systemMessage),
                /Sandbox notes from the operator for this sandbox profile:/,
            );
            assert.equal(getSystemMessageText(workerCreate.systemMessage).includes(FIRST_TURN_NOTE), false);
        } finally {
            for (const id of [...manager.sessions.keys()]) {
                await manager.dropWarmSession(id).catch(() => {});
            }
            fs.rmSync(sessionStateDir, { recursive: true, force: true });
        }

        // (10) Workflow script tool session bound to a Dedicated sandbox with null profileSnapshot never gets fallback notes,
        //      even when resolveSessionOpenCapabilities returns the matching profile with notes.
        const wfTmp = fs.mkdtempSync(path.join(os.tmpdir(), "ps-wf-script-null-snap-"));
        const wfRoot = path.join(wfTmp, "root");
        const wfHomeDir = path.join(wfRoot, "users", "alice");
        fs.mkdirSync(wfHomeDir, { recursive: true });
        const wfModelProviders = new ModelProviderRegistry({
            defaultModel: "fixture:gpt-5.6-terra",
            providers: [{
                id: "fixture",
                type: "openai",
                baseUrl: "http://127.0.0.1:1/v1",
                apiKey: "k",
                models: [{ name: "gpt-5.6-terra" }],
            }],
        });
        const wfSid = "wf-script-null-snap";
        const wfCatalog = {
            getSession: async (id) => ({
                sessionId: id,
                rootSessionId: "parent-ded-null",
                state: "active",
                isSystem: false,
                owner: { provider: "aad", subject: "alice", email: "alice@dev.local" },
                ownerProvider: "aad",
                ownerSubject: "alice",
                ownerEmail: "alice@dev.local",
                toolsSandboxKind: "dedicated",
                model: "fixture:gpt-5.6-terra",
            }),
            getSessionCapabilities: async () => ({ revision: 0, selections: [] }),
            requireSessionSandboxBinding: async (sid) => ({
                sessionId: sid,
                lifetimeId: `life-${sid}`,
                kind: "dedicated",
                sandboxId: "sbx-wf-null",
                membershipState: "active",
                selection: { kind: "dedicated", profileId: "profile-ded" },
            }),
            getSessionSandboxBinding: async (sid) => ({
                sessionId: sid,
                lifetimeId: `life-${sid}`,
                kind: "dedicated",
                sandboxId: "sbx-wf-null",
                membershipState: "active",
                selection: { kind: "dedicated", profileId: "profile-ded" },
            }),
            getToolsSandbox: async () => ({
                sandboxId: "sbx-wf-null",
                allocationId: null,
                providerId: "prov-a",
                profileId: "profile-ded",
                profileRevision: "r1",
                profileSnapshot: null,
                ownerId: "aad:alice",
                lifetime: "dedicated",
                workspaceRef: "wsref:wf-null",
                workspaceRevision: "wrev-1",
            }),
            recordEvents: async () => {},
        };
        const wfSm = new SessionManager(null, null, { modelProviders: wfModelProviders }, path.join(wfTmp, "session-state"));
        wfSm.setWorkspaceProvider({
            listRoots: async () => [{ name: "home", path: wfRoot }],
            ensureAttached: async () => ({ ok: true, path: wfHomeDir, adopt: { instructions: false, folder: true } }),
        }, "w-wf-script-null-snap");
        wfSm.setSessionCatalog(wfCatalog);
        wfSm.setFactStore({
            readFacts: async () => ({ count: 0, facts: [] }),
            storeFact: async () => ({ stored: true }),
            deleteFact: async () => ({ deleted: true }),
        });
        wfSm.setToolsSandboxRuntime({
            providers,
            authority: wfCatalog,
            journal,
            writerLeases,
            describeWorkspace: async () => ({
                workspaceRef: "wsref:wf-null",
                revision: "wrev-1",
                folders: [{ name: "home", sourceRef: "src:home", checkoutRef: null, readOnly: false, required: true }],
                workingDirectory: { folder: "home", relativePath: "" },
            }),
            resolveSessionOpenCapabilities: async (_sid, binding) =>
                await resolveToolsSandboxSessionOpenCapabilities(providers.get(binding.providerId), binding),
        });
        wfSm._listWorkerCliBuiltInNames = async () => ["bash"];
        const wfCaptured = new Map();
        wfSm.ensureClient = async () => ({
            createSession: async (cfg) => {
                wfCaptured.set(cfg.sessionId, cfg.systemMessage);
                fs.mkdirSync(path.join(wfSm.getSessionStateDir(), cfg.sessionId), { recursive: true });
                const defs = Array.isArray(cfg.tools) ? cfg.tools : (cfg.tools?.definitions ?? []);
                const available = cfg.availableTools ?? cfg.tools?.availableTools;
                const availableSet = Array.isArray(available)
                    ? new Set(available.map((n) => (n.startsWith("custom:") ? n.slice("custom:".length) : n)))
                    : null;
                const excluded = new Set(cfg.excludedTools ?? cfg.tools?.excludedTools ?? []);
                return {
                    on: () => {},
                    disconnect: async () => {},
                    registerTools: () => {},
                    rpc: {
                        tasks: { list: async () => ({ tasks: [] }) },
                        tools: {
                            initializeAndValidate: async () => ({ ok: true }),
                            getCurrentMetadata: async () => ({
                                tools: defs
                                    .filter((t) => t?.name
                                        && (!availableSet || availableSet.has(t.name))
                                        && !excluded.has(t.name)
                                        && !excluded.has(`custom:${t.name}`))
                                    .map((t) => ({ name: t.name, parameters: t.parameters ?? { type: "object", properties: {} } })),
                            }),
                        },
                    },
                };
            },
            resumeSession: async () => { throw new Error("unused"); },
            deleteSession: async () => {},
            stop: async () => {},
        });
        wfSm.authorizeWorkflowTools = async () => {};
        try {
            const opened = await wfSm.setUpWorkflowToolSession(wfSid, {
                parentSessionId: "parent-ded-null",
                config: { model: "fixture:gpt-5.6-terra" },
                workspace: { workspace: { schema: 1, root: "home", folder: "users/alice" }, defaults: null },
                tools: [{ name: "bash", namespacedName: "bash" }],
                excludedTools: [],
                capabilities: { revision: 0, selections: [] },
            }, 1, { id: "lease-null" });
            assert.ok(opened.managed);
            const wfSys = JSON.stringify(wfCaptured.get(wfSid) ?? "");
            assert.equal(wfSys.includes("Sandbox notes from the operator"), false);
            assert.equal(wfSys.includes(FIRST_TURN_NOTE), false);
        } finally {
            for (const id of [...wfSm.sessions.keys()]) {
                await wfSm.dropWarmSession(id).catch(() => {});
            }
            fs.rmSync(wfTmp, { recursive: true, force: true });
        }
    });
});
