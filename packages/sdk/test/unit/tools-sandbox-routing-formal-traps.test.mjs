/**
 * Formal Writer-Liveness Traps (RED -> GREEN):
 *   - Trap-2 (portal save against an artifact write): an active unjournaled `art:...` (role: "agent")
 *     lease refuses the save with WORKSPACE_BUSY, and the portal never changes that lease.
 *   - Trap-4 (the look before the change): portal, canvas, and managed read_artifact(toFile) ask for their own lock and
 *     make it young in one statement; a look without an answer changes nothing (unlinks temp, WORKSPACE_BUSY).
 *   - Trap-5 (artifact write symmetry): managed read_artifact(toFile) releases its lease when its write
 *     failed and has ended.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

import {
    ToolsSandboxProviderRegistry,
    createToolsSandboxControlChannel,
    runCoordinatedPortalFileCall,
    runCoordinatedCanvasFileCall,
} from "../../dist/index.js";
import { createArtifactTools } from "../../dist/artifact-tools.js";
import { InMemoryToolsSandboxAuthorityStore, InMemoryManagedToolCallJournalStore, InMemoryToolsSandboxWriterLeaseStore, createInMemoryToolsSandboxStores } from "../../dist/testing/index.js";
import { InMemoryCheckoutWriterLeaseStore } from "../../dist/testing/index.js";

const linuxOnly = process.platform !== "linux" && "managed file writes and the commit fence need Linux";

function makeTempRoot(prefix) {
    const rootPath = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    fs.writeFileSync(path.join(rootPath, ".pilotswarm-export"), "ok\n", "utf8");
    const folderBase = path.join(rootPath, "repo");
    fs.mkdirSync(folderBase, { recursive: true });
    return { rootPath, folderBase };
}

function makeWorkspace(checkoutRef = "chk:traps:repo") {
    return {
        revision: "wrev-traps-1",
        workingFolder: "work",
        folders: [
            {
                name: "work",
                mountPath: "/work",
                access: "read_write",
                checkoutRef,
                kind: "working_folder",
            },
        ],
    };
}

function listTempFiles(dir) {
    return fs.readdirSync(dir).filter((name) => name.includes(".ps-") && name.endsWith(".tmp"));
}

describe("Formal writer-liveness traps: Trap-2, Trap-4, Trap-5", () => {
    it("Trap-2: an artifact write of the agent (art:..., no journal row) refuses a portal save, which leaves its lease as it is; the save runs after its release", { skip: linuxOnly }, async () => {
        const { rootPath, folderBase } = makeTempRoot("ps-trap2-portal-art-");
        try {
            const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();
            const providers = new ToolsSandboxProviderRegistry();

            authority.registerDedicatedSandbox({
                sandboxId: "sb-trap2",
                ownerId: "entra:ana",
                providerId: "fake",
                profileId: "prof",
                profileRevision: "r1",
                workspaceRef: "ws:ded:trap2",
                workspaceRevision: "wrev-traps-1",
            });
            authority.bindSession({
                sessionId: "sess-trap2",
                lifetimeId: "life-trap2",
                kind: "dedicated",
                sandboxId: "sb-trap2",
            });

            const holder = {
                sandboxId: "sb-trap2",
                sessionId: "sess-trap2",
                lifetimeId: "life-trap2",
                role: "agent",
                holderId: "worker-1|art:deadbeef1234:1:aabbcc",
                callId: "art:deadbeef1234",
                leaseEpoch: 1,
            };
            await writerLeases.reserve({ checkoutRefs: ["chk:traps:repo"], holder });
            const before = await writerLeases.list();

            const channel = createToolsSandboxControlChannel({
                providers: providers.asReadOnlyView(),
                authority,
                journal,
                writerLeases,
                ownerId: "portal-p2",
            });

            const save = () => channel.runPortalFileCall({
                sessionId: "sess-trap2",
                surface: "portal",
                op: "write",
                folderName: "work",
                workspace: makeWorkspace("chk:traps:repo"),
                filesConfig: { roots: { work: rootPath }, requireMarker: true },
                request: {
                    op: "write",
                    base: folderBase,
                    rootPath,
                    path: "note.txt",
                    contentBase64: Buffer.from("hi", "utf8").toString("base64"),
                },
            });
            await assert.rejects(save, (err) => err?.code === "WORKSPACE_BUSY" && err.retryable === true);
            assert.deepEqual(await writerLeases.list(), before);
            assert.equal(fs.existsSync(path.join(folderBase, "note.txt")), false);

            await writerLeases.release({ checkoutRefs: ["chk:traps:repo"], holder, proof: "call_exited" });
            await save();
            assert.equal(fs.readFileSync(path.join(folderBase, "note.txt"), "utf8"), "hi");
            assert.deepEqual(await writerLeases.list(), []);
        } finally {
            fs.rmSync(rootPath, { recursive: true, force: true });
        }
    });

    it("Trap-4: the look before the change makes the own lock young, and a look without an answer changes nothing", { skip: linuxOnly }, async () => {
        const { rootPath, folderBase } = makeTempRoot("ps-trap4-portal-look-");
        try {
            for (const [surface, runner] of [["portal", runCoordinatedPortalFileCall], ["canvas", runCoordinatedCanvasFileCall]]) {
                const file = `look-${surface}.txt`;
                fs.writeFileSync(path.join(folderBase, file), "v0", "utf8");
                const store = new InMemoryCheckoutWriterLeaseStore();
                const look = store.transition.bind(store);
                const ages = [];
                let answer = true;
                store.transition = async (req) => {
                    if (!answer) throw new Error("the database is away");
                    const [before] = await store.list();
                    await new Promise((resolve) => setTimeout(resolve, 5));
                    const result = await look(req);
                    const [after] = await store.list();
                    ages.push([after.updatedAt > before.updatedAt, after.acquiredAt === before.acquiredAt, fs.readFileSync(path.join(folderBase, file), "utf8")]);
                    return result;
                };
                const save = (text) => runner({
                    store,
                    workspace: makeWorkspace("chk:traps:repo"),
                    holder: { sandboxId: "sb-trap4", sessionId: "sess-trap4", lifetimeId: "life-trap4", role: "control", callId: `call-${surface}`, leaseEpoch: 1 },
                    filesConfig: { roots: { work: rootPath }, requireMarker: true },
                    resolveFolder: () => ({ base: folderBase, rootPath }),
                    call: { op: "write", folder: "work", path: file, contentBase64: Buffer.from(text, "utf8").toString("base64") },
                    bindingKind: "dedicated",
                });
                await save("v1");
                assert.deepEqual(ages, [[true, true, "v0"]]);
                answer = false;
                await assert.rejects(save("v2"), { code: "WORKSPACE_BUSY", message: "The file was not written: the database did not answer (the database is away)." });
                assert.equal(fs.readFileSync(path.join(folderBase, file), "utf8"), "v1");
                assert.deepEqual([listTempFiles(folderBase), await store.list()], [[], []]);
            }
        } finally {
            fs.rmSync(rootPath, { recursive: true, force: true });
        }
    });

    it("Trap-4 + Trap-5: managed read_artifact(toFile) looks once before it commits, and releases its lease on ENOSPC", { skip: linuxOnly }, async () => {
        const { rootPath, folderBase } = makeTempRoot("ps-trap45-art-");
        try {
            const authority = new InMemoryToolsSandboxAuthorityStore();
            const journal = new InMemoryManagedToolCallJournalStore();
            authority.registerDedicatedSandbox({
                sandboxId: "sb-trap5",
                ownerId: "entra:ana",
                providerId: "fake",
                profileId: "prof",
                profileRevision: "r1",
                workspaceRef: "ws:ded:trap5",
                workspaceRevision: "wrev-traps-1",
            });
            authority.bindSession({
                sessionId: "sess-trap5",
                lifetimeId: "life-trap5",
                kind: "dedicated",
                sandboxId: "sb-trap5",
            });

            const tools = createArtifactTools({
                blobStore: {
                    async downloadArtifact() {
                        const body = Buffer.from("artifact-payload", "utf8");
                        return {
                            filename: "a.txt",
                            contentType: "text/plain",
                            sizeBytes: body.length,
                            sha256: crypto.createHash("sha256").update(body).digest("hex"),
                            body,
                        };
                    },
                },
            });
            const readTool = tools.find((t) => t.name === "read_artifact");

            // 1. Trap-4: one look, before the file is there.
            const fenceOrder = [];
            const rawStore1 = new InMemoryToolsSandboxWriterLeaseStore();
            const spyStore1 = {
                reserve: (req) => rawStore1.reserve(req),
                release: (req) => rawStore1.release(req),
                async transition(req) {
                    fenceOrder.push(fs.existsSync(path.join(folderBase, "ok.txt")));
                    return rawStore1.transition(req);
                },
            };
            const target1 = path.join(folderBase, "ok.txt");
            const res1 = JSON.parse(await readTool.handler(
                { sessionId: "sess-trap5", filename: "a.txt", toFile: target1 },
                {
                    durableSessionId: "sess-trap5",
                    toolCallId: "tc-trap4-art",
                    toolsSandboxArtifacts: {
                        bindingKind: "dedicated",
                        folderRoots: { work: folderBase },
                        workspace: makeWorkspace("chk:traps:repo"),
                        writerLeases: spyStore1,
                        journal,
                        authority,
                        holder: {
                            sandboxId: "sb-trap5",
                            sessionId: "sess-trap5",
                            lifetimeId: "life-trap5",
                            role: "agent",
                            ownerId: "worker-trap5",
                            leaseEpoch: 1,
                        },
                    },
                },
            ));
            assert.equal(res1.success, true);
            assert.deepEqual(fenceOrder, [false]);

            // 2. Trap-5: a write that failed with ENOSPC has ended, so its lease is released.
            const rawStore2 = new InMemoryToolsSandboxWriterLeaseStore();
            const res2 = JSON.parse(await readTool.handler(
                { sessionId: "sess-trap5", filename: "a.txt", toFile: path.join(folderBase, "enospc.txt") },
                {
                    durableSessionId: "sess-trap5",
                    toolCallId: "tc-trap5-enospc",
                    toolsSandboxArtifacts: {
                        bindingKind: "dedicated",
                        folderRoots: { work: folderBase },
                        workspace: makeWorkspace("chk:traps:repo"),
                        writerLeases: rawStore2,
                        journal,
                        authority,
                        holder: {
                            sandboxId: "sb-trap5",
                            sessionId: "sess-trap5",
                            lifetimeId: "life-trap5",
                            role: "agent",
                            ownerId: "worker-trap5",
                            leaseEpoch: 1,
                        },
                        async writeFile() {
                            const err = new Error("ENOSPC");
                            err.code = "ENOSPC";
                            throw err;
                        },
                    },
                },
            ));
            assert.equal(res2.error, "ENOSPC");
            assert.deepEqual(await rawStore2.list(), []);
        } finally {
            fs.rmSync(rootPath, { recursive: true, force: true });
        }
    });
});
