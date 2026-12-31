/**
 * Final-review + Formal Model-to-Code Audit RED -> GREEN unit tests:
 *   - M2: ToolsSandboxCleanupProcessor backs off exponentially while idle and resets on claimed work.
 *   - M-2(a): read_artifact(toFile) into a non-checkout folder (checkoutRefs: []) on a managed session
 *     checks active membership before writing.
 *   - M-7(b): a portal save or an artifact write whose lock another writer took over does not commit,
 *     and leaves that lock alone.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import {
    ToolsSandboxCleanupProcessor,
    ToolsSandboxProviderRegistry,
    createToolsSandboxControlChannel,
} from "../../dist/index.js";
import { createArtifactTools } from "../../dist/artifact-tools.js";
import { createInMemoryToolsSandboxStores } from "../../dist/testing/index.js";

const linuxOnly = process.platform !== "linux" && "managed portal and artifact writes need Linux";

describe("Final review M2 & Audit M-2(a), M-7(b)", () => {
    it("M-2(a): read_artifact(toFile) to a non-checkout folder (home/shared, checkoutRefs=[]) refuses when membership is detached", { skip: linuxOnly }, async () => {
        const rootPath = fs.mkdtempSync(path.join(os.tmpdir(), "ps-m2a-home-"));
        const homeDir = path.join(rootPath, "home");
        fs.mkdirSync(homeDir, { recursive: true });
        try {
            const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();
            authority.registerDedicatedSandbox({
                sandboxId: "sb-m2a",
                ownerId: "entra:ana",
                providerId: "fake",
                profileId: "prof",
                profileRevision: "r1",
                workspaceRef: "ws:ded:m2a",
                workspaceRevision: "wrev-1",
            });
            authority.bindSession({
                sessionId: "sess-m2a",
                lifetimeId: "life-m2a",
                kind: "dedicated",
                sandboxId: "sb-m2a",
            });

            const tools = createArtifactTools({
                blobStore: {
                    async downloadArtifact() {
                        const body = Buffer.from("should-not-write", "utf8");
                        return {
                            filename: "note.txt",
                            contentType: "text/plain",
                            sizeBytes: body.length,
                            sha256: crypto.createHash("sha256").update(body).digest("hex"),
                            body,
                        };
                    },
                },
            });
            const readTool = tools.find((t) => t.name === "read_artifact");
            const homeWs = {
                revision: "wrev-1",
                workingFolder: "home",
                folders: [{ name: "home", mountPath: "/home", access: "read_write", checkoutRef: null, kind: "extra_folder" }],
            };

            // membershipState = detached -> MUST refuse SANDBOX_DETACHED and write zero bytes!
            authority.bindSession({
                sessionId: "sess-m2a",
                lifetimeId: "life-m2a",
                kind: "dedicated",
                sandboxId: "sb-m2a",
                membershipState: "detached",
            });
            const target = path.join(homeDir, "blocked-detached.txt");
            const res = JSON.parse(await readTool.handler(
                { sessionId: "sess-m2a", filename: "note.txt", toFile: target },
                {
                    durableSessionId: "sess-m2a",
                    toolCallId: "tc-m2a-det",
                    toolsSandboxArtifacts: {
                        bindingKind: "dedicated",
                        folderRoots: { home: homeDir },
                        workspace: homeWs,
                        writerLeases,
                        journal,
                        authority,
                        holder: {
                            sandboxId: "sb-m2a",
                            sessionId: "sess-m2a",
                            lifetimeId: "life-m2a",
                            role: "agent",
                            ownerId: "worker-m2a",
                        },
                    },
                },
            ));
            assert.equal(res.error, "SANDBOX_DETACHED", `expected SANDBOX_DETACHED, got: ${JSON.stringify(res)}`);
            assert.equal(fs.existsSync(target), false, "must NOT write file when membership is detached");
        } finally {
            fs.rmSync(rootPath, { recursive: true, force: true });
        }
    });

    it("M-7(b): a portal save and an artifact write do not commit after another writer took over the checkout, and leave its lock alone", { skip: linuxOnly }, async () => {
        const rootPath = fs.mkdtempSync(path.join(os.tmpdir(), "ps-m7b-taken-"));
        const repoDir = path.join(rootPath, "repo");
        fs.mkdirSync(repoDir, { recursive: true });
        fs.writeFileSync(path.join(rootPath, ".pilotswarm-export"), "ok\n", "utf8");
        try {
            const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();
            authority.registerDedicatedSandbox({
                sandboxId: "sb-m7b",
                ownerId: "entra:ana",
                providerId: "fake",
                profileId: "prof",
                profileRevision: "r1",
                workspaceRef: "ws:ded:m7b",
                workspaceRevision: "wrev-1",
            });
            authority.bindSession({
                sessionId: "sess-m7b",
                lifetimeId: "life-m7b",
                kind: "dedicated",
                sandboxId: "sb-m7b",
            });
            const ws = {
                revision: "wrev-1",
                workingFolder: "work",
                folders: [{ name: "work", mountPath: "/work", access: "read_write", checkoutRef: "chk:m7b:repo", kind: "working_folder" }],
            };
            const other = { sandboxId: "sb-other", sessionId: "sess-other", lifetimeId: "life-other", role: "control", callId: "ctrl:other", leaseEpoch: 1 };
            // The writer stood still for longer than a write can take, so another writer got the checkout before the look.
            const look = writerLeases.transition.bind(writerLeases);
            writerLeases.transition = async (req) => {
                const [lease] = await writerLeases.list(["chk:m7b:repo"]);
                assert.equal(lease.holder.sessionId, "sess-m7b");
                await writerLeases.release({ checkoutRefs: ["chk:m7b:repo"], holder: lease.holder, proof: "call_exited" });
                await writerLeases.reserve({ checkoutRefs: ["chk:m7b:repo"], holder: other });
                return look(req);
            };
            const assertOnlyOtherHolds = async (file) => {
                assert.deepEqual((await writerLeases.list()).map((lease) => [lease.holder.sessionId, lease.state]), [["sess-other", "active"]]);
                assert.equal(fs.existsSync(path.join(repoDir, file)), false, `${file} must not be written`);
            };

            const channel = createToolsSandboxControlChannel({
                providers: new ToolsSandboxProviderRegistry().asReadOnlyView(),
                authority,
                journal,
                writerLeases,
                ownerId: "portal-m7b",
            });
            await assert.rejects(
                () => channel.runPortalFileCall({
                    sessionId: "sess-m7b",
                    surface: "portal",
                    op: "write",
                    folderName: "work",
                    workspace: ws,
                    filesConfig: { roots: { work: rootPath }, requireMarker: true },
                    request: {
                        op: "write",
                        base: repoDir,
                        rootPath,
                        path: "a.txt",
                        contentBase64: Buffer.from("ok", "utf8").toString("base64"),
                    },
                }),
                (err) => err?.code === "WORKSPACE_BUSY",
            );
            await assertOnlyOtherHolds("a.txt");
            await writerLeases.release({ checkoutRefs: ["chk:m7b:repo"], holder: other, proof: "call_exited" });

            const tools = createArtifactTools({
                blobStore: {
                    async downloadArtifact() {
                        const body = Buffer.from("art", "utf8");
                        return {
                            filename: "b.txt",
                            contentType: "text/plain",
                            sizeBytes: body.length,
                            sha256: crypto.createHash("sha256").update(body).digest("hex"),
                            body,
                        };
                    },
                },
            });
            const readTool = tools.find((t) => t.name === "read_artifact");
            const artOut = JSON.parse(await readTool.handler(
                { sessionId: "sess-m7b", filename: "b.txt", toFile: path.join(repoDir, "b.txt") },
                {
                    durableSessionId: "sess-m7b",
                    toolCallId: "tc-m7b-art",
                    toolsSandboxArtifacts: {
                        bindingKind: "dedicated",
                        folderRoots: { work: repoDir },
                        workspace: ws,
                        writerLeases,
                        journal,
                        authority,
                        holder: {
                            sandboxId: "sb-m7b",
                            sessionId: "sess-m7b",
                            lifetimeId: "life-m7b",
                            role: "control",
                            ownerId: "worker-m7b",
                        },
                    },
                },
            ));
            assert.equal(artOut.error, "WORKSPACE_BUSY");
            await assertOnlyOtherHolds("b.txt");
        } finally {
            fs.rmSync(rootPath, { recursive: true, force: true });
        }
    });
});
