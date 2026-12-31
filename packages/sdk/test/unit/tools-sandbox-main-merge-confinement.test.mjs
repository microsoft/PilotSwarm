/**
 * Security confinement regression tests for the origin/main (PR #562) merge
 * into ToolsSandbox:
 *  - Main's widened Worker jail (workspaceFileRoots / workingDirectory /
 *    sessionFileRoots) applies ONLY to non-sandbox sessions.
 *  - Managed ToolsSandbox sessions fail closed if toolsSandboxArtifacts is
 *    missing rather than falling through to the non-sandbox Worker jail.
 *  - Managed write_artifact(fromFile) publishes live "artifacts" updates on
 *    both the O_NOFOLLOW fd path and the control-channel readFile path while
 *    still suppressing owner-only and reserved canvas files.
 */
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createArtifactTools } from "../../dist/artifact-tools.js";
import { ManagedSession } from "../../dist/managed-session.js";
import { FilesystemArtifactStore } from "../../dist/session-store.js";
import { WebhookRuntime } from "../../dist/webhook-runtime.js";

const linuxOnly = process.platform !== "linux" && "managed artifact file access needs Linux";

const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

function makeHarness() {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-tsbx-merge-")));
    const store = new FilesystemArtifactStore(path.join(root, "store"));
    const published = [];
    const catalog = {
        publishLive: async (sessionId, topic, input, updatedBy) => {
            published.push({ sessionId, topic, input, updatedBy });
            return { seq: published.length, sizeBytes: 64, payload: input.patch || {} };
        },
    };
    const tools = createArtifactTools({ blobStore: store, catalog });
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    const call = async (name, params, context) =>
        JSON.parse(String(await byName[name].handler(params, context)));
    return {
        root,
        store,
        published,
        tools,
        call,
        cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
    };
}

test("managed ToolsSandbox session without toolsSandboxArtifacts fails closed on fromFile and toFile even when workspaceFileRoots are present", async () => {
    const h = makeHarness();
    const wsDir = path.join(h.root, "ws");
    fs.mkdirSync(wsDir, { recursive: true });
    const srcFile = path.join(wsDir, "secret.txt");
    fs.writeFileSync(srcFile, "do-not-bypass\n", "utf8");
    const destFile = path.join(wsDir, "written.txt");

    try {
        // Seed an artifact via inline content so toFile has a valid source artifact.
        const seeded = await h.call(
            "write_artifact",
            { filename: "seed.txt", content: "payload\n" },
            { durableSessionId: "sess-sbx-1", isManagedToolsSandbox: true },
        );
        assert.equal(seeded.success, true);

        const managedMissingArtifactsCtx = {
            durableSessionId: "sess-sbx-1",
            isManagedToolsSandbox: true,
            workingDirectory: wsDir,
            workspaceFileRoots: [wsDir],
        };

        const up = await h.call(
            "write_artifact",
            { fromFile: srcFile, filename: "leaked.txt" },
            managedMissingArtifactsCtx,
        );
        assert.equal(up.error, "WORKSPACE_UNAVAILABLE");

        const down = await h.call(
            "read_artifact",
            { sessionId: "sess-sbx-1", filename: "seed.txt", toFile: destFile },
            managedMissingArtifactsCtx,
        );
        assert.equal(down.error, "WORKSPACE_UNAVAILABLE");
        assert.equal(fs.existsSync(destFile), false, "failed-closed toFile must not write");

        // Also fail closed if toolsSandboxArtifacts has bindingKind === "null" while isManagedToolsSandbox === true.
        const nullBindingCtx = {
            ...managedMissingArtifactsCtx,
            toolsSandboxArtifacts: { bindingKind: "null", authorizedRoots: [wsDir] },
        };
        const upNull = await h.call(
            "write_artifact",
            { fromFile: srcFile, filename: "leaked-null.txt" },
            nullBindingCtx,
        );
        assert.equal(upNull.error, "WORKSPACE_UNAVAILABLE");

        const downNull = await h.call(
            "read_artifact",
            { sessionId: "sess-sbx-1", filename: "seed.txt", toFile: destFile },
            nullBindingCtx,
        );
        assert.equal(downNull.error, "WORKSPACE_UNAVAILABLE");
        assert.equal(fs.existsSync(destFile), false);
    } finally {
        h.cleanup();
    }
});

test("ManagedSession omits workspaceFileRoots/workingDirectory and marks isManagedToolsSandbox on sandboxed sessions only", async () => {
    const h = makeHarness();
    const wsDir = path.join(h.root, "ws-managed");
    const extraDir = path.join(h.root, "ws-extra");
    fs.mkdirSync(wsDir, { recursive: true });
    fs.mkdirSync(extraDir, { recursive: true });

    let capturedManagedCtx = null;
    let capturedWorkerCtx = null;
    const probeTool = (capture) => ({
        name: "probe_ctx",
        description: "Capture invocation context",
        parameters: { type: "object", properties: {} },
        handler: async (_args, ctx) => {
            capture(ctx);
            return "ok";
        },
    });
    const cli = { abort: async () => {}, rpc: { tasks: { list: async () => ({ tasks: [] }) } } };
    const sharedAttach = {
        root: "r",
        rootPath: h.root,
        path: wsDir,
        realPath: wsDir,
        extras: [{ name: "extra-a", root: "r", folder: "ws-extra", rootPath: h.root, path: extraDir, realPath: extraDir, required: true }],
        defaultExtras: [],
    };

    try {
        const managedSession = new ManagedSession("sess-sbx-2", cli, {
            tools: [probeTool((ctx) => { capturedManagedCtx = ctx; })],
            workingDirectory: wsDir,
            workspaceAttach: sharedAttach,
            isManagedToolsSandbox: true,
        });
        const managedTurnState = { pendingActions: [], queuedActions: [], subAgents: [], session: null, waitThreshold: 30, stop: new AbortController() };
        const managedHandlers = Object.fromEntries(managedSession.buildToolHandlers(managedTurnState).map((t) => [t.name, t.handler]));
        await managedHandlers.probe_ctx({}, { toolCallId: "tc-managed-1" });

        assert.equal(capturedManagedCtx.isManagedToolsSandbox, true);
        assert.equal(capturedManagedCtx.workspaceFileRoots, undefined, "managed session must not expose widened Worker workspaceFileRoots");
        assert.equal(capturedManagedCtx.workingDirectory, undefined, "managed session must not expose widened Worker workingDirectory");

        const workerSession = new ManagedSession("sess-worker-1", cli, {
            tools: [probeTool((ctx) => { capturedWorkerCtx = ctx; })],
            workingDirectory: wsDir,
            workspaceAttach: sharedAttach,
            isManagedToolsSandbox: false,
        });
        const workerTurnState = { pendingActions: [], queuedActions: [], subAgents: [], session: null, waitThreshold: 30, stop: new AbortController() };
        const workerHandlers = Object.fromEntries(workerSession.buildToolHandlers(workerTurnState).map((t) => [t.name, t.handler]));
        await workerHandlers.probe_ctx({}, { toolCallId: "tc-worker-1" });

        assert.equal(capturedWorkerCtx.isManagedToolsSandbox, undefined);
        assert.deepEqual(capturedWorkerCtx.workspaceFileRoots, [wsDir, extraDir]);
        assert.equal(capturedWorkerCtx.workingDirectory, wsDir);
    } finally {
        h.cleanup();
    }
});

test("managed write_artifact(fromFile) announces live artifact changes on both O_NOFOLLOW fd and control-channel readFile paths", { skip: linuxOnly }, async () => {
    const h = makeHarness();
    const mountRoot = path.join(h.root, "mount");
    const subRoot = path.join(mountRoot, "work");
    fs.mkdirSync(subRoot, { recursive: true });
    const realFile = path.join(subRoot, "report.md");
    fs.writeFileSync(realFile, "# Managed Report\n", "utf8");

    try {
        // 1. O_NOFOLLOW fd path
        const fdCtx = {
            durableSessionId: "sess-sbx-3",
            isManagedToolsSandbox: true,
            toolsSandboxArtifacts: {
                bindingKind: "dedicated",
                folderRoots: { work: subRoot },
                folderMountRoots: { work: mountRoot },
                authorizedRoots: [subRoot],
                mountRoots: { [subRoot]: mountRoot },
            },
        };
        const fdRes = await h.call("write_artifact", { fromFile: realFile, filename: "report.md" }, fdCtx);
        assert.equal(fdRes.success, true);

        // 2. Control-channel readFile path
        const remotePayload = Buffer.from("# Remote Sandbox File\n", "utf8");
        const ccCtx = {
            durableSessionId: "sess-sbx-3",
            isManagedToolsSandbox: true,
            toolsSandboxArtifacts: {
                bindingKind: "shared",
                authorizedRoots: [],
                readFile: async (p) => {
                    assert.equal(p, "/sandbox-only/summary.md");
                    return remotePayload;
                },
            },
        };
        const ccRes = await h.call("write_artifact", { fromFile: "/sandbox-only/summary.md", filename: "summary.md", contentType: "text/markdown" }, ccCtx);
        assert.equal(ccRes.success, true);

        // 3. Reserved canvas shell via control-channel readFile is NOT announced; owner-only is refused.
        const canvasRes = await h.call("write_artifact", { fromFile: "/sandbox-only/summary.md", filename: "canvas.html", contentType: "text/html" }, ccCtx);
        assert.equal(canvasRes.success, true);
        const ownerOnlyRes = await h.call(
            "write_artifact",
            { fromFile: "/sandbox-only/summary.md", filename: "base-instructions-0123456789abcdef.md", contentType: "text/markdown" },
            ccCtx,
        );
        assert.equal(ownerOnlyRes.error, "ARTIFACT_OWNER_ONLY");

        assert.deepEqual(h.published, [
            {
                sessionId: "sess-sbx-3",
                topic: "artifacts",
                input: { patch: { "report.md": sha(Buffer.from("# Managed Report\n", "utf8")) } },
                updatedBy: "artifact-store",
            },
            {
                sessionId: "sess-sbx-3",
                topic: "artifacts",
                input: { patch: { "summary.md": sha(remotePayload) } },
                updatedBy: "artifact-store",
            },
        ]);
    } finally {
        h.cleanup();
    }
});

test("a webhook delivery to a session detached from its sandbox ends at once instead of retrying", async () => {
    const failed = [];
    const runtime = Object.create(WebhookRuntime.prototype);
    Object.assign(runtime, {
        routeTimeoutMs: 5_000,
        store: { failOutbox: async (input) => { failed.push(input); return input.terminalStatus; } },
        routeItem: async () => { throw Object.assign(new Error("detached"), { code: "SANDBOX_DETACHED" }); },
    });
    await runtime.processItemWithTimeout({ outboxId: "o1", receiptId: "r1", attempts: 1, maxAttempts: 8 });
    assert.equal(failed.length, 1);
    assert.equal(failed[0].retryable, false);
    assert.equal(failed[0].terminalStatus, "target_terminal");
});
