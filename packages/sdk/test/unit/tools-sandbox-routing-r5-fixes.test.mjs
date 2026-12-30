/**
 * Round 5 review fixes (RED -> GREEN):
 *   - R5-M1(b): Commit fence in portal, canvas, and artifact temp-file+rename writes:
 *     after writing the temp file and immediately before rename, asks for the writer's own
 *     lease row and makes it young; if gone or not held by this writer, deletes the temp file and fails with
 *     WORKSPACE_BUSY without renaming.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

import {
    runCoordinatedPortalFileCall,
    runCoordinatedCanvasFileCall,
} from "../../dist/index.js";
import { createArtifactTools } from "../../dist/artifact-tools.js";
import { InMemoryToolsSandboxWriterLeaseStore } from "../../dist/testing/index.js";
import { InMemoryCheckoutWriterLeaseStore } from "../../dist/testing/index.js";

const linuxOnly = process.platform !== "linux" && "managed file writes and the commit fence need Linux";

function makeTempWorkspaceRoot(prefix) {
    const rootPath = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    fs.writeFileSync(path.join(rootPath, ".pilotswarm-export"), "ok\n", "utf8");
    const folderBase = path.join(rootPath, "repo");
    fs.mkdirSync(folderBase, { recursive: true });
    return { rootPath, folderBase };
}

function makeWorkspaceDescriptor(checkoutRef = "chk:r5:repo") {
    return {
        revision: "wrev-r5-1",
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

describe("Round 5 review fixes: R5-M1(b) commit fences", () => {
    it("a delete and a new folder look at the lock before they change anything", { skip: linuxOnly }, async () => {
        const { rootPath, folderBase } = makeTempWorkspaceRoot("ps-r5-delete-fence-");
        try {
            const kept = path.join(folderBase, "kept.txt");
            fs.writeFileSync(kept, "of the next writer", "utf8");
            const run = (call, lost) => {
                const store = new InMemoryCheckoutWriterLeaseStore();
                const holder = { sandboxId: "sb-r5", sessionId: "sess-r5", lifetimeId: "life-r5", role: "control", holderId: "portal-p1|call", callId: "call", leaseEpoch: 1 };
                const { reserve, transition } = store;
                let held;
                store.reserve = (req) => reserve.call(store, { ...req, holder: held = req.holder });
                store.transition = async (req) => {
                    if (lost) await store.release({ checkoutRefs: ["chk:r5:repo"], holder: held, proof: "call_exited" });
                    return transition.call(store, req);
                };
                return runCoordinatedPortalFileCall({ store, holder, workspace: makeWorkspaceDescriptor(), filesConfig: { roots: { work: rootPath }, requireMarker: true },
                    resolveFolder: () => ({ base: folderBase, rootPath }), call: { folder: "work", ...call }, bindingKind: "dedicated" });
            };
            await assert.rejects(run({ op: "delete", path: "kept.txt" }, true), { code: "WORKSPACE_BUSY" });
            await assert.rejects(run({ op: "mkdir", path: "new" }, true), { code: "WORKSPACE_BUSY" });
            assert.deepEqual(fs.readdirSync(folderBase), ["kept.txt"]);
            await run({ op: "delete", path: "kept.txt" }, false);
            await run({ op: "mkdir", path: "new" }, false);
            assert.deepEqual(fs.readdirSync(folderBase), ["new"]);
        } finally {
            fs.rmSync(rootPath, { recursive: true, force: true });
        }
    });

    it("R5-M1(b): portal and canvas writes look at their own lease row after temp write and before rename; lost lease unlinks temp file and fails WORKSPACE_BUSY", { skip: linuxOnly }, async () => {
        const { rootPath, folderBase } = makeTempWorkspaceRoot("ps-r5-portal-fence-");
        try {
            for (const surface of ["portal", "canvas"]) {
                const fileName = `total-${surface}.txt`;
                const targetFile = path.join(folderBase, fileName);
                fs.writeFileSync(targetFile, "initial-v0", "utf8");
                const v0Etag = "sha256:" + crypto.createHash("sha256").update("initial-v0", "utf8").digest("hex");

                const rawStore = new InMemoryCheckoutWriterLeaseStore();
                let looks = 0;
                let reservedHolder = null;
                const fencedStore = {
                    async reserve(req) {
                        reservedHolder = req.holder;
                        return rawStore.reserve(req);
                    },
                    release: (req) => rawStore.release(req),
                    list: (refs) => rawStore.list(refs),
                    async transition(req) {
                        looks++;
                        // P1 stood still after it wrote its temp file. Its lock got too old, and an agent wrote newer content.
                        if (reservedHolder) {
                            await rawStore.release({
                                checkoutRefs: ["chk:r5:repo"],
                                holder: reservedHolder,
                                proof: "call_exited",
                            });
                            fs.writeFileSync(targetFile, `agent-newer-edit-${surface}`, "utf8");
                        }
                        return rawStore.transition(req);
                    },
                };

                const runner = surface === "canvas" ? runCoordinatedCanvasFileCall : runCoordinatedPortalFileCall;
                await assert.rejects(
                    () => runner({
                        store: fencedStore,
                        workspace: makeWorkspaceDescriptor("chk:r5:repo"),
                        holder: {
                            sandboxId: "sb-r5",
                            sessionId: "sess-r5",
                            lifetimeId: "life-r5",
                            role: "control",
                            holderId: "portal-p1|call-r5",
                            callId: `call-r5-${surface}`,
                            leaseEpoch: 1,
                        },
                        filesConfig: { roots: { work: rootPath }, requireMarker: true },
                        resolveFolder: () => ({ base: folderBase, rootPath }),
                        call: {
                            op: "write",
                            folder: "work",
                            path: fileName,
                            contentBase64: Buffer.from(`stale-p1-clobber-${surface}`, "utf8").toString("base64"),
                            ifMatch: v0Etag,
                        },
                        bindingKind: "dedicated",
                    }),
                    (err) => err?.code === "WORKSPACE_BUSY",
                    `${surface} write must fail WORKSPACE_BUSY when commit fence detects lost lease`,
                );

                assert.ok(
                    looks === 1,
                    `${surface} write must look at its own lease row in the commit fence before rename`,
                );
                assert.equal(
                    fs.readFileSync(targetFile, "utf8"),
                    `agent-newer-edit-${surface}`,
                    `${surface} write must NOT clobber the agent's newer edit`,
                );
                assert.deepEqual(
                    listTempFiles(folderBase),
                    [],
                    `${surface} write must unlink its temp file when the commit fence rejects`,
                );
            }
        } finally {
            fs.rmSync(rootPath, { recursive: true, force: true });
        }
    });

    it("R5-M1(b): managed read_artifact(toFile) looks at its own lease row after temp write and before rename; lost lease unlinks temp file and fails WORKSPACE_BUSY", { skip: linuxOnly }, async () => {
        const { rootPath, folderBase } = makeTempWorkspaceRoot("ps-r5-art-fence-");
        try {
            const targetFile = path.join(folderBase, "report.txt");
            fs.writeFileSync(targetFile, "initial-v0", "utf8");

            const rawStore = new InMemoryToolsSandboxWriterLeaseStore();
            let looks = 0;
            let reservedHolder = null;
            const fencedWriterLeases = {
                async reserve(req) {
                    reservedHolder = req.holder;
                    return rawStore.reserve(req);
                },
                async release(req) {
                    return rawStore.release(req);
                },
                async transition(req) {
                    looks++;
                    if (reservedHolder) {
                        await rawStore.transition({
                            checkoutRefs: ["chk:r5:repo"],
                            holder: reservedHolder,
                            state: "job_running",
                        });
                        await rawStore.release({
                            checkoutRefs: ["chk:r5:repo"],
                            holder: reservedHolder,
                            proof: "job_tree_exited",
                        });
                        fs.writeFileSync(targetFile, "agent-authoritative-artifact-v2", "utf8");
                    }
                    return rawStore.transition(req);
                },
            };

            const blobStore = {
                async downloadArtifact() {
                    return {
                        filename: "report.txt",
                        contentType: "text/plain",
                        sizeBytes: Buffer.byteLength("stale-worker-artifact-clobber", "utf8"),
                        sha256: crypto.createHash("sha256").update("stale-worker-artifact-clobber").digest("hex"),
                        body: Buffer.from("stale-worker-artifact-clobber", "utf8"),
                    };
                },
            };

            const tools = createArtifactTools({ blobStore });
            const readTool = tools.find((t) => t.name === "read_artifact");
            assert.ok(readTool, "read_artifact tool must exist");

            const rawResult = await readTool.handler(
                { sessionId: "sess-art-r5", filename: "report.txt", toFile: targetFile },
                {
                    durableSessionId: "sess-art-r5",
                    toolCallId: "tc-art-r5",
                    toolsSandboxArtifacts: {
                        bindingKind: "dedicated",
                        folderRoots: { work: folderBase },
                        workspace: makeWorkspaceDescriptor("chk:r5:repo"),
                        writerLeases: fencedWriterLeases,
                        holder: {
                            sandboxId: "sb-art-r5",
                            sessionId: "sess-art-r5",
                            lifetimeId: "life-art-r5",
                            role: "control",
                            ownerId: "worker-r5-art",
                            leaseEpoch: 1,
                        },
                    },
                },
            );
            const parsed = typeof rawResult === "string" ? JSON.parse(rawResult) : rawResult;
            assert.equal(parsed?.error, "WORKSPACE_BUSY", `expected WORKSPACE_BUSY, got: ${JSON.stringify(parsed)}`);
            assert.ok(looks === 1, "read_artifact(toFile) must look at its own lease row in the commit fence");
            assert.equal(
                fs.readFileSync(targetFile, "utf8"),
                "agent-authoritative-artifact-v2",
                "read_artifact(toFile) must NOT rename over newer edits after losing its lease",
            );
            assert.deepEqual(
                listTempFiles(folderBase),
                [],
                "read_artifact(toFile) must delete its temp file when commit fence fails",
            );
        } finally {
            fs.rmSync(rootPath, { recursive: true, force: true });
        }
    });
});
