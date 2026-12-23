import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FilesystemArtifactStore } from "pilotswarm-sdk";
import { NodeSdkTransport } from "../src/node-sdk-transport.js";
import { handleCanvasArtifactMessage } from "../../ui/react/src/canvas-artifact-bridge.js";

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
        root: dir,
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
        // Positive control: the same transport publishes an ordinary name.
        await h.transport.uploadArtifactContent("sess-9", "canvas-notes.md", "content", "text/markdown");
        assert.deepEqual(h.published.map((p) => Object.keys(p.input.patch)), [["canvas-notes.md"]]);
    } finally {
        h.cleanup();
    }
});

test("uploadArtifactContent swallows publishLive failures and keeps upload succeeding", async () => {
    const attempts = [];
    const h = makeTransport({
        publishLive: async (sessionId, topic, input) => {
            attempts.push({ sessionId, topic, input });
            throw new Error("live plane down");
        },
    });
    try {
        const res = await h.transport.uploadArtifactContent("sess-9", "ok.md", "fine", "text/markdown");
        assert.equal(res.filename, "ok.md");
        assert.equal(res.sizeBytes, 4);
        assert.deepEqual(attempts, [{ sessionId: "sess-9", topic: "artifacts", input: { patch: { "ok.md": sha(Buffer.from("fine")) } } }]);
    } finally {
        h.cleanup();
    }
});

test("uploadArtifactContent keeps working when the management client has no shared storage", async () => {
    const h = makeTransport();
    const working = h.transport.mgmt;
    let storageReads = 0;
    h.transport.mgmt = { _sharedClientStorage: () => { storageReads += 1; throw new Error("not started"); } };
    try {
        const res = await h.transport.uploadArtifactContent("sess-9", "plain.md", "text", "text/markdown");
        assert.equal(res.filename, "plain.md");
        assert.equal(storageReads, 1, "the publish was attempted");
        assert.deepEqual(h.published, []);
        // Positive control: once storage is there, the next upload publishes.
        h.transport.mgmt = working;
        await h.transport.uploadArtifactContent("sess-9", "plain.md", "text v2", "text/markdown");
        assert.deepEqual(h.published.map((p) => p.input.patch), [{ "plain.md": sha(Buffer.from("text v2")) }]);
    } finally {
        h.cleanup();
    }
});

test("canvas-artifact read of a missing file through the real store answers NOT_FOUND", async () => {
    const h = makeTransport();
    try {
        const replies = [];
        await handleCanvasArtifactMessage({
            payload: { type: "canvas-artifact", id: 1, op: "read", filename: "missing.md" },
            sessionId: "sess-9",
            fromLive: true,
            controller: { transport: h.transport },
            post: (message) => replies.push(message),
        });
        assert.equal(replies.length, 1);
        assert.equal(replies[0].ok, false);
        assert.equal(replies[0].code, "NOT_FOUND");

        await h.transport.uploadArtifactContent("sess-9", "present.md", "# Here", "text/markdown");
        await handleCanvasArtifactMessage({
            payload: { type: "canvas-artifact", id: 2, op: "read", filename: "present.md" },
            sessionId: "sess-9",
            fromLive: true,
            controller: { transport: h.transport },
            post: (message) => replies.push(message),
        });
        assert.deepEqual(replies[1].result, { filename: "present.md", text: "# Here", sha256: sha(Buffer.from("# Here")), sizeBytes: 6 });
    } finally {
        h.cleanup();
    }
});

test("copyArtifact publishes the copy's sha256 on the target session", async () => {
    const h = makeTransport();
    try {
        await h.transport.uploadArtifactContent("sess-9", "source.md", "# Source\n", "text/markdown");
        h.published.length = 0;
        const copied = await h.transport.copyArtifact("sess-9", "source.md", "sess-10", "copy.md");
        assert.equal(copied.filename, "copy.md");
        assert.equal(copied.sha256, sha(Buffer.from("# Source\n")));
        assert.deepEqual(h.published, [{
            sessionId: "sess-10",
            topic: "artifacts",
            input: { patch: { "copy.md": sha(Buffer.from("# Source\n")) } },
            updatedBy: "artifact-store",
        }]);
        // A copy onto a reserved or owner-only name is not announced (positive control above).
        await h.transport.copyArtifact("sess-9", "source.md", "sess-10", "canvas.html");
        assert.equal(h.published.length, 1);
    } finally {
        h.cleanup();
    }
});

test("copyArtifact with a mismatching expectedSha256 copies nothing, keeps the destination, and announces nothing", async () => {
    const h = makeTransport();
    try {
        await h.transport.uploadArtifactContent("sess-9", "source.md", "# Source v2\n", "text/markdown");
        await h.transport.uploadArtifactContent("sess-10", "copy.md", "# Kept\n", "text/markdown");
        h.published.length = 0;
        await assert.rejects(
            h.transport.copyArtifact("sess-9", "source.md", "sess-10", "copy.md", { expectedSha256: sha(Buffer.from("# Source v1\n")) }),
            (error) => error.code === "SHA_MISMATCH" && error.status === 409 && /Nothing was copied/.test(error.message),
        );
        assert.equal(await h.transport.downloadArtifact("sess-10", "copy.md"), "# Kept\n", "the destination keeps its bytes");
        assert.deepEqual(h.published, [], "a refused copy is never announced");

        // A matching digest copies and announces the copy, as without one.
        const expected = sha(Buffer.from("# Source v2\n"));
        const copied = await h.transport.copyArtifact("sess-9", "source.md", "sess-10", "copy.md", { expectedSha256: expected });
        assert.equal(copied.sha256, expected);
        assert.deepEqual(h.published, [{
            sessionId: "sess-10",
            topic: "artifacts",
            input: { patch: { "copy.md": expected } },
            updatedBy: "artifact-store",
        }]);
    } finally {
        h.cleanup();
    }
});

/** sess-10/copy.md exists and is pinned; the test's copy must leave it exactly so. */
async function seedPinnedDestination(h) {
    await h.transport.uploadArtifactContent("sess-10", "copy.md", "# Kept\n", "text/markdown");
    await h.transport.setArtifactPinned("sess-10", "copy.md", true);
    h.published.length = 0;
}

async function assertDestinationKept(h) {
    assert.equal(await h.transport.downloadArtifact("sess-10", "copy.md"), "# Kept\n", "the destination keeps its bytes");
    const meta = await h.transport.getArtifactMetadata("sess-10", "copy.md");
    assert.equal(meta.pinned, true, "the destination stays pinned");
    assert.equal(meta.sha256, sha(Buffer.from("# Kept\n")));
    assert.deepEqual(h.published, [], "a refused copy is never announced");
}

test("copyArtifact of a legacy source without a stored digest checks the bytes and keeps the destination", async () => {
    const h = makeTransport();
    try {
        await h.transport.uploadArtifactContent("sess-9", "source.md", "# Source v2\n", "text/markdown");
        // A legacy artifact: its metadata carries no sha256.
        const metaPath = path.join(h.root, "artifacts", "sess-9", ".ps-artifact-metadata", `${sha(Buffer.from("source.md"))}.json`);
        const stored = JSON.parse(fs.readFileSync(metaPath, "utf8"));
        delete stored.sha256;
        fs.writeFileSync(metaPath, JSON.stringify(stored));
        assert.equal((await h.transport.getArtifactMetadata("sess-9", "source.md")).sha256, undefined, "the source has no stored digest");
        await seedPinnedDestination(h);

        await assert.rejects(
            h.transport.copyArtifact("sess-9", "source.md", "sess-10", "copy.md", { expectedSha256: sha(Buffer.from("# Source v1\n")) }),
            (error) => error.code === "SHA_MISMATCH" && error.status === 409 && /Nothing was copied/.test(error.message),
        );
        await assertDestinationKept(h);
    } finally {
        h.cleanup();
    }
});

test("copyArtifact whose source is rewritten during the call checks the bytes it read and keeps the destination", async () => {
    const h = makeTransport();
    try {
        await h.transport.uploadArtifactContent("sess-9", "source.md", "# Source v1\n", "text/markdown");
        await seedPinnedDestination(h);
        const expected = sha(Buffer.from("# Source v1\n"));
        // The source is rewritten just before the copy reads it: the bytes read are v2.
        const store = h.transport.artifactStore;
        const realDownload = store.downloadArtifact.bind(store);
        store.downloadArtifact = async (...args) => {
            store.downloadArtifact = realDownload;
            await store.uploadArtifact("sess-9", "source.md", "# Source v2\n", "text/markdown");
            return realDownload(...args);
        };
        await assert.rejects(
            h.transport.copyArtifact("sess-9", "source.md", "sess-10", "copy.md", { expectedSha256: expected }),
            (error) => error.code === "SHA_MISMATCH" && error.status === 409 && error.actualSha256 === sha(Buffer.from("# Source v2\n")),
        );
        await assertDestinationKept(h);
    } finally {
        h.cleanup();
    }
});

test("copyArtifact compares expectedSha256 exactly: a padded or blank digest is refused, never trimmed or ignored", async () => {
    const h = makeTransport();
    try {
        await h.transport.uploadArtifactContent("sess-9", "source.md", "# Source\n", "text/markdown");
        await seedPinnedDestination(h);
        const valid = sha(Buffer.from("# Source\n"));
        for (const expectedSha256 of [`${valid} `, ` ${valid}`, "   ", ""]) {
            await assert.rejects(
                h.transport.copyArtifact("sess-9", "source.md", "sess-10", "copy.md", { expectedSha256 }),
                (error) => error.code === "SHA_MISMATCH" && error.status === 409 && error.expectedSha256 === expectedSha256,
                JSON.stringify(expectedSha256),
            );
            await assertDestinationKept(h);
        }
        // Positive control: the exact digest copies and announces the copy.
        const copied = await h.transport.copyArtifact("sess-9", "source.md", "sess-10", "copy.md", { expectedSha256: valid });
        assert.equal(copied.sha256, valid);
        assert.deepEqual(h.published.map((p) => p.input.patch), [{ "copy.md": valid }]);
    } finally {
        h.cleanup();
    }
});

test("copyArtifact passes expectedSha256 on as given: an array holding the digest is refused, never coerced", async () => {
    const h = makeTransport();
    try {
        await h.transport.uploadArtifactContent("sess-9", "source.md", "# Source\n", "text/markdown");
        await seedPinnedDestination(h);
        const valid = sha(Buffer.from("# Source\n"));
        await assert.rejects(
            h.transport.copyArtifact("sess-9", "source.md", "sess-10", "copy.md", { expectedSha256: [valid] }),
            (error) => error.code === "SHA_MISMATCH" && error.status === 409
                && error.actualSha256 === valid && Array.isArray(error.expectedSha256),
        );
        await assertDestinationKept(h);
    } finally {
        h.cleanup();
    }
});

test("deleteArtifact publishes a null member so the name leaves the live map; a missing file publishes nothing", async () => {
    const h = makeTransport();
    try {
        await h.transport.uploadArtifactContent("sess-9", "gone.md", "bye", "text/markdown");
        h.published.length = 0;
        assert.equal(await h.transport.deleteArtifact("sess-9", "gone.md"), true);
        assert.deepEqual(h.published, [{
            sessionId: "sess-9",
            topic: "artifacts",
            input: { patch: { "gone.md": null } },
            updatedBy: "artifact-store",
        }]);
        assert.equal(await h.transport.deleteArtifact("sess-9", "gone.md"), false);
        assert.equal(h.published.length, 1, "nothing was deleted, so nothing is announced");
        await h.transport.uploadArtifactContent("sess-9", "canvas2.html", "<p>x</p>", "text/html");
        await h.transport.deleteArtifact("sess-9", "canvas2.html");
        assert.equal(h.published.length, 1, "a canvas slot document is never announced");
    } finally {
        h.cleanup();
    }
});

test("a publish refused at the live row's size cap is logged once, and the write still succeeds", async () => {
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => { warnings.push(args.join(" ")); };
    const h = makeTransport({ publishLive: async () => ({ refused: true, currentSizeBytes: 262_000 }) });
    try {
        const res = await h.transport.uploadArtifactContent("sess-9", "full.md", "x", "text/markdown");
        assert.equal(res.filename, "full.md");
        assert.deepEqual(warnings, ["[artifact-live] live_state cap reached for session sess-9 (262000 bytes); skipped 'full.md'"]);
        // A deletion always fits (it shrinks the row), but a refusal there is logged the same way.
        await h.transport.deleteArtifact("sess-9", "full.md");
        assert.equal(warnings.length, 2);
        assert.match(warnings[1], /skipped 'full\.md'/);
    } finally {
        console.warn = originalWarn;
        h.cleanup();
    }
});
