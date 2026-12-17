import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FilesystemArtifactStore } from "pilotswarm-sdk";
import { NodeSdkTransport } from "../src/node-sdk-transport.js";

const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

function makeTransport({ publishLive } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-host-art-live-"));
    const transport = new NodeSdkTransport({
        store: "sqlite::memory:",
        mode: "local",
    });
    transport.artifactStore = new FilesystemArtifactStore(path.join(dir, "artifacts"));
    const published = [];
    const catalog = {
        publishLive: publishLive === undefined
            ? async (sessionId, topic, input, updatedBy) => {
                published.push({ sessionId, topic, input, updatedBy });
                return { seq: published.length, sizeBytes: 64, payload: input.patch || {} };
            }
            : publishLive,
    };
    transport.mgmt = { _sharedClientStorage: () => ({ catalog }) };
    return {
        transport,
        published,
        cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
    };
}

test("uploadArtifactContent publishes artifacts live patch for normal uploads", async () => {
    const h = makeTransport();
    try {
        const res = await h.transport.uploadArtifactContent("sess-9", "report.md", "# Report\n", "text/markdown");
        assert.equal(res.filename, "report.md");
        assert.equal(res.sizeBytes, Buffer.byteLength("# Report\n", "utf8"));

        const b64 = Buffer.from("hello base64", "utf8").toString("base64");
        const res2 = await h.transport.uploadArtifactContent("sess-9", "note.txt", b64, "text/plain", "base64");
        assert.equal(res2.filename, "note.txt");

        assert.deepEqual(h.published, [
            {
                sessionId: "sess-9",
                topic: "artifacts",
                input: { patch: { "report.md": sha(Buffer.from("# Report\n")) } },
                updatedBy: "artifact-store",
            },
            {
                sessionId: "sess-9",
                topic: "artifacts",
                input: { patch: { "note.txt": sha(Buffer.from("hello base64")) } },
                updatedBy: "artifact-store",
            },
        ]);
    } finally {
        h.cleanup();
    }
});

test("uploadArtifactContent skips live publish for reserved canvas shells and owner-only artifacts", async () => {
    const h = makeTransport();
    try {
        for (const name of [
            "canvas.html",
            "canvas2.html",
            "canvas10.html",
            "base-instructions-0123456789abcdef.md",
        ]) {
            await h.transport.uploadArtifactContent("sess-9", name, "content", "text/plain");
        }
        assert.deepEqual(h.published, []);
    } finally {
        h.cleanup();
    }
});

test("uploadArtifactContent swallows publishLive failures and keeps upload succeeding", async () => {
    const h = makeTransport({
        publishLive: async () => {
            throw new Error("live plane down");
        },
    });
    try {
        const res = await h.transport.uploadArtifactContent("sess-9", "ok.md", "fine", "text/markdown");
        assert.equal(res.filename, "ok.md");
        assert.equal(res.sizeBytes, 4);
    } finally {
        h.cleanup();
    }
});

test("uploadArtifactContent keeps working when the management client has no shared storage", async () => {
    const h = makeTransport();
    h.transport.mgmt = { _sharedClientStorage: () => { throw new Error("not started"); } };
    try {
        const res = await h.transport.uploadArtifactContent("sess-9", "plain.md", "text", "text/markdown");
        assert.equal(res.filename, "plain.md");
        assert.deepEqual(h.published, []);
    } finally {
        h.cleanup();
    }
});
