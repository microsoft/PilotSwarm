/**
 * Part 3 + N2 RED -> GREEN unit tests:
 *   1. Member-scoped checkout writer leases (RULING):
 *      - Same member (sandboxId, sessionId, lifetimeId, role="agent") holding a checkout
 *        via a running background write job admits further write calls AND `stop_bash`
 *        without WORKSPACE_BUSY.
 *      - Short follow-up write call exiting does NOT release the member's checkout lease
 *        while the background job is still running (no premature release!).
 *      - Stopping the background job via `stop_bash` triggers exit confirmation and
 *        releases the lease so Member B can immediately write.
 *      - Member B's write AND a portal/canvas save (`role="control"`) are refused
 *        immediately with `WORKSPACE_BUSY` naming the holding session AND running job.
 *      - A write without a result does not hold its own member back. It locks out all other
 *        writers until the end of its processes is proven.
 *   2. N2 (final-pilotswarm-r2):
 *      - When `read_artifact(toFile)` gets no answer to its look at the lock,
 *        the temporary file is deleted AND the active checkout lease is released with
 *        proof `call_exited` (never leaked as a live active lease).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
    ToolsSandboxDispatcher,
    ToolsSandboxError,
    ToolsSandboxProviderRegistry,
    computeToolsSandboxCatalogDigest,
} from "../../dist/index.js";
import { createArtifactTools } from "../../dist/artifact-tools.js";
import { createInMemoryToolsSandboxStores } from "../../dist/testing/index.js";
import { CALL_MAY_STILL_RUN } from "../../dist/tools-sandbox-call-end.js";

const linuxOnly = process.platform !== "linux" && "managed artifact file writes need Linux";

const CATALOG_TOOLS = [
    { name: "bash", parameters: { type: "object", properties: { command: { type: "string" } } } },
    { name: "stop_bash", parameters: { type: "object", properties: { shellId: { type: "string" } } } },
];
const CATALOG = {
    ref: "proc-runtime24:r1:v2",
    digest: computeToolsSandboxCatalogDigest(CATALOG_TOOLS),
};
const WORKSPACE = {
    workspaceRef: "ws:shared:box-m",
    revision: "wrev-m-1",
    folders: [
        { name: "work", sourceRef: "ref:work", checkoutRef: "chk:shared:app", readOnly: false, required: true },
    ],
    workingDirectory: { folder: "work", relativePath: "" },
};

describe("Part 3 (Member-scoped checkout leases) & N2 (release after a failed look)", () => {
    it("Part 3: same member with a running background job runs further writes & stop_bash without premature release; Member B & portal get WORKSPACE_BUSY naming session + job", async () => {
        const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();

        let bgAlive = true;
        const fakeProvider = {
            id: "fake-bg",
            async listProfiles() {
                return [{
                    profileId: "proc-runtime24",
                    revision: "r1",
                    label: "Fake BG",
                    accessSummary: "isolated",
                    modes: ["shared", "dedicated"],
                    available: true,
                    programs: ["bash"],
                    supportsBackground: true,
                }];
            },
            async acquire(req) {
                const startId = "start-m-1";
                return {
                    kind: "managed",
                    startId,
                    workspaceRevision: req.workspace?.revision ?? null,
                    catalogDigest: req.catalog.digest,
                    sandbox: {
                        async invoke(call) {
                            if (call.name === "bash" && call.arguments?.mode === "async") {
                                bgAlive = true;
                                return {
                                    callId: call.callId,
                                    ref: call.ref,
                                    result: { shellId: "srv-1", status: "running" },
                                    exitCode: 0,
                                    jobTreeState: "running",
                                };
                            }
                            if (call.name === "stop_bash") {
                                bgAlive = false;
                                return {
                                    callId: call.callId,
                                    ref: call.ref,
                                    result: { shellId: "srv-1", stopped: true },
                                    exitCode: 0,
                                    jobTreeState: "exited",
                                };
                            }
                            return {
                                callId: call.callId,
                                ref: call.ref,
                                result: { ok: true, cmd: call.arguments?.command },
                                exitCode: 0,
                                jobTreeState: "exited",
                            };
                        },
                        async lookup(ref) {
                            if (ref.callId === "call-a-bg") {
                                return {
                                    status: "completed",
                                    outcome: {
                                        callId: ref.callId,
                                        ref,
                                        result: { shellId: "srv-1" },
                                        exitCode: 0,
                                        jobTreeState: bgAlive ? "running" : "exited",
                                    },
                                };
                            }
                            return { status: "notStarted" };
                        },
                        async cancel() { bgAlive = false; },
                        async readOutput() { return new Uint8Array(); },
                    },
                };
            },
            async releaseSession() {}, async stop() {}, async release() {},
        };

        const registry = new ToolsSandboxProviderRegistry();
        registry.register(fakeProvider);
        authority.registerSharedSandbox({
            sandboxId: "box-m",
            ownerId: "dev:alice",
            providerId: "fake-bg",
            profileId: "proc-runtime24",
            profileRevision: "r1",
            workspaceRef: WORKSPACE.workspaceRef,
            workspaceRevision: WORKSPACE.revision,
        });
        authority.bindSession({ sessionId: "sess-a", lifetimeId: "life-a", kind: "shared", sandboxId: "box-m" });
        authority.bindSession({ sessionId: "sess-b", lifetimeId: "life-b", kind: "shared", sandboxId: "box-m" });

        const dispatcher = new ToolsSandboxDispatcher({
            providers: registry.asReadOnlyView(),
            authority,
            journal,
            writerLeases,
            ownerId: "worker-m",
        });

        // 1. Member A starts background server -> lease held in job_running.
        const r1 = await dispatcher.invoke({
            sessionId: "sess-a",
            role: "agent",
            callId: "call-a-bg",
            turnId: "t1",
            sourceCallId: "sc1",
            name: "bash",
            arguments: { mode: "async", command: "http-server" },
            executionClass: "write",
            catalog: CATALOG,
            workspace: WORKSPACE,
        });
        assert.equal(r1.jobTreeState, "running");
        assert.equal((await writerLeases.list(["chk:shared:app"]))[0]?.state, "job_running");

        // 2. Same member A runs another write call -> ADMITTED, and exiting does NOT drop the lease!
        const r2 = await dispatcher.invoke({
            sessionId: "sess-a",
            role: "agent",
            callId: "call-a-followup",
            turnId: "t2",
            sourceCallId: "sc2",
            name: "bash",
            arguments: { command: "echo hi > note.txt" },
            executionClass: "write",
            catalog: CATALOG,
            workspace: WORKSPACE,
        });
        assert.equal(r2.exitCode, 0);
        const leasesAfterFollowup = await writerLeases.list(["chk:shared:app"]);
        assert.equal(leasesAfterFollowup.length, 1, "lease MUST stay held while A's background server still runs");
        assert.equal(leasesAfterFollowup[0].state, "job_running", "lease state MUST stay job_running");

        // 3. Member B write call -> refused immediately with state-specific WORKSPACE_BUSY (m2: no session/call IDs leaked in message text).
        await assert.rejects(
            () => dispatcher.invoke({
                sessionId: "sess-b",
                role: "agent",
                callId: "call-b-conflict",
                turnId: "tb1",
                sourceCallId: "scb1",
                name: "bash",
                arguments: { command: "echo b > note.txt" },
                executionClass: "write",
                catalog: CATALOG,
                workspace: WORKSPACE,
            }),
            (err) => err instanceof ToolsSandboxError
                && err.code === "WORKSPACE_BUSY"
                && err.message.includes("reserved by a background job")
                && !err.message.includes("sess-a"),
            "Member B conflict must return state-specific WORKSPACE_BUSY (reserved by a background job) without leaking session IDs into message text",
        );

        // 4. Portal save (role='control' for SAME session sess-a!) -> STILL refused WORKSPACE_BUSY!
        const portalReserve = await writerLeases.reserve({
            checkoutRefs: ["chk:shared:app"],
            holder: {
                sandboxId: "box-m",
                sessionId: "sess-a",
                lifetimeId: "life-a",
                role: "control",
                holderId: "portal-p1|ctrl:0:save",
                callId: "ctrl:0:save",
                leaseEpoch: 1,
            },
        });
        assert.equal(portalReserve.ok, false);
        assert.equal(portalReserve.code, "WORKSPACE_BUSY");
        assert.ok(String(portalReserve.message).includes("reserved by a background job"));
        assert.equal(portalReserve.conflicts[0]?.holder?.sessionId, "sess-a");

        // 5. Same member A stops the background job with stop_bash -> admitted AND releases lease!
        const r3 = await dispatcher.invoke({
            sessionId: "sess-a",
            role: "agent",
            callId: "call-a-stop",
            turnId: "t3",
            sourceCallId: "sc3",
            name: "stop_bash",
            arguments: { shellId: "srv-1" },
            executionClass: "write",
            catalog: CATALOG,
            workspace: WORKSPACE,
        });
        assert.equal(r3.exitCode, 0);
        assert.deepEqual(await writerLeases.list(["chk:shared:app"]), [], "stopping background server must release checkout lease");

        // 6. Now Member B can write!
        const r4 = await dispatcher.invoke({
            sessionId: "sess-b",
            role: "agent",
            callId: "call-b-after-stop",
            turnId: "tb2",
            sourceCallId: "scb2",
            name: "bash",
            arguments: { command: "echo b-ok > note.txt" },
            executionClass: "write",
            catalog: CATALOG,
            workspace: WORKSPACE,
        });
        assert.equal(r4.exitCode, 0);
    });

    it("Part 3 invariant: after a write of Member A without a result, Member A goes on writing, and Member B & portal get WORKSPACE_BUSY until its end is proven", async () => {
        const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();

        const sent = [];
        const fakeProvider = {
            id: "fake-proc",
            async listProfiles() {
                return [{
                    profileId: "proc-runtime24",
                    revision: "v1",
                    label: "Fake Proc",
                    accessSummary: "isolated",
                    modes: ["shared", "dedicated"],
                    available: true,
                    programs: ["bash"],
                    supportsBackground: true,
                }];
            },
            async acquire({ binding, catalog }) {
                return {
                    kind: "managed",
                    startId: "start-1",
                    catalogDigest: catalog.digest,
                    workspaceRevision: WORKSPACE.revision,
                    sandbox: {
                        async invoke(call) {
                            sent.push(call.callId);
                            if (call.callId !== "call-a-cut") return { callId: call.callId, ref: call.ref, result: "ok", exitCode: 0, jobTreeState: "exited" };
                            throw new ToolsSandboxError({
                                code: "PROVIDER_UNAVAILABLE",
                                retryable: false,
                                message: "Executor faulted after dispatch; call outcome is unknown. Do not replay.",
                            });
                        },
                        async lookup() { return { status: "unknown", jobTreeState: "unknown" }; },
                        async cancel() {},
                        async readOutput() { return new Uint8Array(); },
                    },
                };
            },
            async releaseSession() {}, async stop() {}, async release() {},
        };

        const registry = new ToolsSandboxProviderRegistry();
        registry.register(fakeProvider);
        authority.registerSharedSandbox({
            sandboxId: "sb-u",
            ownerId: "dev:alice",
            providerId: "fake-proc",
            profileId: "proc-runtime24",
            profileRevision: "v1",
            workspaceRef: WORKSPACE.workspaceRef,
            workspaceRevision: WORKSPACE.revision,
        });
        authority.bindSession({ sessionId: "sess-a", lifetimeId: "life-a", kind: "shared", sandboxId: "sb-u" });
        authority.bindSession({ sessionId: "sess-b", lifetimeId: "life-b", kind: "shared", sandboxId: "sb-u" });

        const dispatcher = new ToolsSandboxDispatcher({
            providers: registry.asReadOnlyView(),
            authority,
            journal,
            writerLeases,
            ownerId: "worker-1",
        });

        const write = (member, callId) => dispatcher.invoke({
            sessionId: `sess-${member}`,
            role: "agent",
            callId,
            turnId: "t1",
            sourceCallId: `sc-${callId}`,
            name: "bash",
            arguments: { command: `echo ${callId} >> out.txt` },
            executionClass: "write",
            catalog: CATALOG,
            workspace: WORKSPACE,
        });
        const leaseStates = async () => (await writerLeases.list(["chk:shared:app"])).map((lease) => [lease.holder.sessionId, lease.state]);

        // The answer of Member A's write does not arrive, and the sandbox does not know whether something of it still runs.
        await assert.rejects(write("a", "call-a-cut"), (err) => err?.code === "CALL_OUTCOME_UNKNOWN" && err.message === CALL_MAY_STILL_RUN);
        const [cut] = await journal.listAll();
        assert.deepEqual([cut.status, cut.jobTreeState, cut.outcome], ["failed", "unknown", { end: "noResult", error: CALL_MAY_STILL_RUN }]);
        assert.deepEqual(await leaseStates(), [["sess-a", "job_running"]]);

        // Member A goes on writing. The end of its next write does not free the checkout.
        assert.equal((await write("a", "call-a-next")).exitCode, 0);
        assert.deepEqual(await leaseStates(), [["sess-a", "job_running"]]);

        // Member B and the portal are refused, without the name of the session that holds the checkout.
        await assert.rejects(write("b", "call-b-early"), (err) => err?.code === "WORKSPACE_BUSY" && !String(err.message).includes("sess-a"));
        const portalSave = await writerLeases.reserve({
            checkoutRefs: ["chk:shared:app"],
            holder: { sandboxId: "sb-u", sessionId: "sess-a", lifetimeId: "life-a", role: "control", callId: "ctrl:save", leaseEpoch: 1 },
        });
        assert.equal(portalSave.code, "WORKSPACE_BUSY");

        // The confirmed release of the pod proves the end of the cut write.
        await journal.updateJobTreeState(cut, "exited");
        assert.deepEqual((await journal.getCall(cut)).outcome, cut.outcome, "its words stay");
        await writerLeases.settleMemberLeases({ sandboxId: "sb-u", sessionId: "sess-a", lifetimeId: "life-a", role: "agent", liveWriteCalls: await journal.listAll() });
        assert.equal((await write("b", "call-b-late")).exitCode, 0);
        assert.deepEqual(sent, ["call-a-cut", "call-a-next", "call-b-late"], "no write was sent twice");
    });

    it("N2: read_artifact(toFile) whose look at its lock gets no answer deletes temp file AND releases active checkout lease (no leak)", { skip: linuxOnly }, async () => {
        const rootPath = fs.mkdtempSync(path.join(os.tmpdir(), "ps-n2-art-hb-"));
        const repoDir = path.join(rootPath, "repo");
        fs.mkdirSync(repoDir, { recursive: true });
        const targetFile = path.join(repoDir, "n2.txt");
        fs.writeFileSync(targetFile, "untouched-v0", "utf8");

        try {
            const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();
            authority.registerDedicatedSandbox({
                sandboxId: "sb-n2",
                ownerId: "dev:alice",
                providerId: "fake",
                profileId: "proc-runtime24",
                profileRevision: "r1",
                workspaceRef: "ws:ded:n2",
                workspaceRevision: "wrev-n2",
            });
            authority.bindSession({ sessionId: "sess-n2", lifetimeId: "life-n2", kind: "dedicated", sandboxId: "sb-n2" });

            const tools = createArtifactTools({
                blobStore: {
                    async downloadArtifact() {
                        const body = Buffer.from("n2-should-not-commit", "utf8");
                        return {
                            filename: "n2.txt",
                            contentType: "text/plain",
                            sizeBytes: body.length,
                            sha256: crypto.createHash("sha256").update(body).digest("hex"),
                            body,
                        };
                    },
                },
            });
            const readTool = tools.find((t) => t.name === "read_artifact");

            const raw = await readTool.handler(
                { sessionId: "sess-n2", filename: "n2.txt", toFile: targetFile },
                {
                    durableSessionId: "sess-n2",
                    toolCallId: "tc-n2-hb-fail",
                    toolsSandboxArtifacts: {
                        bindingKind: "dedicated",
                        folderRoots: { work: repoDir },
                        workspace: WORKSPACE,
                        writerLeases: {
                            reserve: (req) => writerLeases.reserve(req),
                            release: (req) => writerLeases.release(req),
                            transition: async () => { throw new Error("transient DB outage during the look"); },
                        },
                        journal,
                        authority,
                        holder: {
                            sandboxId: "sb-n2",
                            sessionId: "sess-n2",
                            lifetimeId: "life-n2",
                            role: "agent",
                            ownerId: "worker-n2",
                            leaseEpoch: 1,
                        },
                    },
                },
            );
            const parsed = JSON.parse(raw);
            assert.equal(parsed.error, "WORKSPACE_BUSY", `expected WORKSPACE_BUSY, got: ${raw}`);
            assert.equal(fs.readFileSync(targetFile, "utf8"), "untouched-v0", "target file must not be overwritten");
            const leftoverTmp = fs.readdirSync(repoDir).filter((n) => n.includes(".ps-") && n.endsWith(".tmp"));
            assert.deepEqual(leftoverTmp, [], "temp file must be deleted");

            // N2 assertion: the active checkout lease MUST be released (zero leaked leases)!
            const remainingLeases = await writerLeases.list(["chk:shared:app"]);
            assert.deepEqual(
                remainingLeases,
                [],
                `N2: a look without an answer must release active checkout lease with proof call_exited, leaked: ${JSON.stringify(remainingLeases)}`,
            );
        } finally {
            fs.rmSync(rootPath, { recursive: true, force: true });
        }
    });
});
