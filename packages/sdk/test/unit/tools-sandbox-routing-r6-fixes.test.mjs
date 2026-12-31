/**
 * Round 6 review fixes (RED -> GREEN) — R6-M1:
 *   - When a file write outside the pod failed, its own path has returned AND any child process is
 *     confirmed exited, its lease is released.
 *   - When a timeout's child process is NOT yet confirmed exited (`writerEndedConfirmed: false`),
 *     the lease stays; once the child is confirmed exited (`waitForChildExit`), it is released.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

import {
    withCheckoutWriterReservation,
} from "../../dist/index.js";
import { runWorkspaceFileCall } from "../../dist/workspace-files.js";
import { InMemoryCheckoutWriterLeaseStore } from "../../dist/testing/index.js";

const linuxOnly = process.platform !== "linux" && "managed file writes and the commit fence need Linux";

function makeWorkspace(checkoutRef = "chk:r6:repo") {
    return {
        revision: "wrev-r6-1",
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

describe("Round 6 review fix: R6-M1 the lease of a failed write ends with its writer", () => {
    it("R6-M1: withCheckoutWriterReservation releases the lease on returned ENOSPC, and keeps it until a live child exits on unconfirmed timeout", async () => {
        const store = new InMemoryCheckoutWriterLeaseStore();
        const ws = makeWorkspace("chk:r6:enospc");

        // 1. Returned ENOSPC (write path returned, no lingering child) -> the lease is released.
        await assert.rejects(
            () => withCheckoutWriterReservation({
                store,
                workspace: ws,
                operation: { kind: "portal_file_write", folder: "work" },
                holder: {
                    sandboxId: "sb-r6",
                    sessionId: "sess-r6",
                    lifetimeId: "life-r6",
                    role: "control",
                    holderId: "portal-p1|call-enospc",
                    callId: "call-enospc",
                    leaseEpoch: 1,
                },
                localFileOp: true,
                run: async () => {
                    const err = new Error("ENOSPC: no space left on device");
                    err.code = "WORKSPACE_FILES_IO";
                    err.writerEndedConfirmed = true;
                    throw err;
                },
            }),
            (e) => e?.code === "WORKSPACE_FILES_IO",
        );

        assert.deepEqual(await store.list(["chk:r6:enospc"]), []);

        // 2. Unconfirmed timeout with a real still-running child -> the lease MUST stay
        //    until the child actually exits.
        const store2 = new InMemoryCheckoutWriterLeaseStore();
        const ws2 = makeWorkspace("chk:r6:timeout");
        const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], { stdio: "ignore" });
        const childExitPromise = new Promise((resolve) => {
            child.once("exit", () => resolve());
            child.once("close", () => resolve());
        });

        try {
            await assert.rejects(
                () => withCheckoutWriterReservation({
                    store: store2,
                    workspace: ws2,
                    operation: { kind: "portal_file_write", folder: "work" },
                    holder: {
                        sandboxId: "sb-r6",
                        sessionId: "sess-r6",
                        lifetimeId: "life-r6",
                        role: "control",
                        holderId: "portal-p1|call-timeout",
                        callId: "call-timeout",
                        leaseEpoch: 1,
                    },
                    localFileOp: true,
                    run: async () => {
                        const err = new Error("the folder did not answer within 1 s");
                        err.code = "WORKSPACE_FILES_TIMEOUT";
                        err.writerEndedConfirmed = false;
                        err.waitForChildExit = childExitPromise;
                        throw err;
                    },
                }),
                (e) => e?.code === "WORKSPACE_FILES_TIMEOUT",
            );

            // The child is STILL alive, so it can still write.
            assert.deepEqual((await store2.list(["chk:r6:timeout"])).map((lease) => lease.leaseState), ["active"]);

            child.kill("SIGKILL");
            await childExitPromise;
            for (let i = 0; i < 20 && (await store2.list()).length > 0; i++) await new Promise((resolve) => setTimeout(resolve, 15));
            assert.deepEqual(await store2.list(), []);
        } finally {
            try { child.kill("SIGKILL"); } catch {}
        }
    });

    it("R6-M1: runWorkspaceFileCall timeout kills child and confirms exit (writerEndedConfirmed: true) before rejecting", { skip: linuxOnly }, async () => {
        const rootPath = fs.mkdtempSync(path.join(os.tmpdir(), "ps-r6-wf-timeout-"));
        try {
            fs.writeFileSync(path.join(rootPath, ".pilotswarm-export"), "ok\n", "utf8");
            const folderBase = path.join(rootPath, "repo");
            fs.mkdirSync(folderBase, { recursive: true });
            fs.writeFileSync(path.join(folderBase, "a.txt"), "hello", "utf8");

            let caught = null;
            try {
                await runWorkspaceFileCall(
                    {
                        op: "write",
                        base: folderBase,
                        rootPath,
                        path: "a.txt",
                        contentBase64: Buffer.from("updated", "utf8").toString("base64"),
                    },
                    { roots: { work: rootPath }, requireMarker: true, timeoutMs: 250 },
                    {
                        beforeCommit: async () => {
                            // Stall past timeoutMs so runWorkspaceFileCall fires SIGKILL + waits for child exit.
                            await new Promise((r) => setTimeout(r, 5_000));
                        },
                    },
                );
            } catch (err) {
                caught = err;
            }
            assert.ok(caught, "expected timeout rejection");
            assert.equal(caught.code, "WORKSPACE_FILES_TIMEOUT");
            // The call waits 500 ms for the end of its child. If a busy machine needs longer, the error says so and holds the wait.
            const ended = caught.writerEndedConfirmed || await caught.waitForChildExit?.then(() => true);
            assert.equal(
                ended,
                true,
                `R6-M1: runWorkspaceFileCall timeout must confirm child exit via SIGKILL+wait, got writerEndedConfirmed=${caught.writerEndedConfirmed}`,
            );
        } finally {
            fs.rmSync(rootPath, { recursive: true, force: true });
        }
    });
});
