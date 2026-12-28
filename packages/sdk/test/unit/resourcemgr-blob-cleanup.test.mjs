/**
 * Unit tests for Resource Manager blob classification, storage stats, and
 * orphaned blob cleanup (`purge_orphaned_blobs`, `get_storage_stats`).
 *
 * Uses an in-memory fake ContainerClient with the real SessionBlobStore —
 * no Azure service required.
 *
 * Run: node --test test/unit/resourcemgr-blob-cleanup.test.mjs  (requires a prior build)
 */

import test from "node:test";
import assert from "node:assert/strict";
import { SessionBlobStore } from "../../dist/blob-store.js";
import * as resourcemgrTools from "../../dist/resourcemgr-tools.js";

/**
 * Minimal in-memory Azure ContainerClient double supporting the exact surface
 * exercised by SessionBlobStore (delete, deleteAllEpochs, deleteArtifacts) and
 * Resource Manager tools (get_storage_stats, purge_orphaned_blobs).
 */
function createFakeContainer(initialBlobs) {
    /** @type {Map<string, { size: number, metadata: Record<string, string> }>} */
    const blobs = new Map();
    for (const entry of initialBlobs) {
        blobs.set(entry.name, {
            size: entry.size ?? 1024,
            metadata: entry.metadata ? { ...entry.metadata } : {},
        });
    }

    const deletedNames = [];

    const containerClient = {
        async *listBlobsFlat(options = {}) {
            const prefix = options?.prefix ?? "";
            const includeMetadata = options?.includeMetadata === true;
            // Snapshot keys so deletion during iteration matches Azure listing semantics.
            for (const [name, entry] of [...blobs.entries()]) {
                if (prefix && !name.startsWith(prefix)) continue;
                yield {
                    name,
                    properties: { contentLength: entry.size },
                    ...(includeMetadata ? { metadata: { ...entry.metadata } } : {}),
                };
            }
        },
        getBlockBlobClient(name) {
            return {
                async deleteIfExists() {
                    const existed = blobs.delete(name);
                    if (existed) deletedNames.push(name);
                    return { succeeded: existed };
                },
            };
        },
    };

    const blobStore = new SessionBlobStore({
        containerClient,
        containerName: "copilot-sessions",
    });

    return {
        blobs,
        deletedNames,
        blobStore,
        remainingNames() {
            return [...blobs.keys()].sort();
        },
    };
}

function createTools(blobStore, liveSessionIds) {
    const catalog = {
        async listSessions() {
            return liveSessionIds.map((sessionId) => ({ sessionId }));
        },
    };
    const tools = resourcemgrTools.createResourceManagerTools({
        catalog,
        duroxideClient: null,
        blobStore,
    });
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    return {
        purge: byName.get("purge_orphaned_blobs"),
        stats: byName.get("get_storage_stats"),
    };
}

test("live session state and artifacts (.tar.gz pinned/unpinned, x.e1.tar.br, report.md) all survive confirm: true", async () => {
    const S = "sess-live-1";
    const initial = [
        { name: `${S}.tar.gz`, size: 2048 },
        { name: `${S}.meta.json`, size: 256 },
        { name: `artifacts/${S}/report.md`, size: 512 },
        { name: `artifacts/${S}/backup.tar.gz`, size: 4096, metadata: { pinned: "1" } },
        { name: `artifacts/${S}/other.tar.gz`, size: 1024 },
        { name: `artifacts/${S}/x.e1.tar.br`, size: 3072 },
    ];
    const fake = createFakeContainer(initial);
    const { purge } = createTools(fake.blobStore, [S]);

    const result = await purge.handler({ confirm: true });
    assert.equal(result.dryRun, false);
    assert.equal(result.orphansDeleted, 0);
    assert.deepEqual(fake.deletedNames, []);
    assert.deepEqual(fake.remainingNames(), initial.map((b) => b.name).sort());
});

test("orphaned saved state and metadata are both deleted, while unpaired .meta.json stays (also with artifacts)", async () => {
    const fake = createFakeContainer([
        { name: "sess-live.tar.gz" },
        { name: "sess-live.meta.json" },
        { name: "sess-dead.tar.gz" },
        { name: "sess-dead.meta.json" },
        { name: "sess-meta-only.meta.json" },
        { name: "gone.meta.json" },
        { name: "artifacts/gone/backup.tar.gz" },
    ]);
    const { purge } = createTools(fake.blobStore, ["sess-live"]);

    const dryRun = await purge.handler({});
    assert.deepEqual([...dryRun.orphanIds].sort(), ["gone", "sess-dead"]);

    const result = await purge.handler({ confirm: true });
    assert.equal(result.dryRun, false);
    assert.equal(result.orphansDeleted, 2);
    assert.deepEqual([...fake.deletedNames].sort(), [
        "artifacts/gone/backup.tar.gz",
        "sess-dead.meta.json",
        "sess-dead.tar.gz",
    ]);
    assert.deepEqual(fake.remainingNames(), [
        "gone.meta.json",
        "sess-live.meta.json",
        "sess-live.tar.gz",
        "sess-meta-only.meta.json",
    ]);
});

test("orphaned epoch snapshot is deleted while live session epoch snapshot stays", async () => {
    const fake = createFakeContainer([
        { name: "sess-live.e1.tar.br" },
        { name: "sess-dead.e1.tar.br" },
        { name: "sess-dead.e2.v3.tar.br" },
    ]);
    const { purge } = createTools(fake.blobStore, ["sess-live"]);

    const result = await purge.handler({ confirm: true });
    assert.equal(result.dryRun, false);
    assert.equal(result.orphansDeleted, 1);
    assert.deepEqual(fake.remainingNames(), ["sess-live.e1.tar.br"]);
});

test("gone session artifacts: unpinned ones go, pinned ones stay, and pinned-only sessions produce zero candidates", async () => {
    const G = "sess-gone";
    const P = "sess-pinned-only";
    const fake = createFakeContainer([
        { name: `artifacts/${G}/notes.md` },
        { name: `artifacts/${G}/temp.tar.gz` },
        { name: `artifacts/${G}/scratch.e1.tar.br` },
        { name: `artifacts/${G}/keep.md`, metadata: { pinned: "1" } },
        { name: `artifacts/${G}/deliverable.tar.gz`, metadata: { pinned: "1" } },
        { name: `artifacts/${G}/pinned.e1.tar.br`, metadata: { pinned: "1" } },
        { name: `artifacts/${P}/backup.tar.gz`, metadata: { pinned: "1" } },
    ]);
    const { purge } = createTools(fake.blobStore, []);

    const result = await purge.handler({ confirm: true });
    assert.equal(result.dryRun, false);
    assert.equal(result.orphansDeleted, 1);
    assert.deepEqual(fake.remainingNames(), [
        `artifacts/${G}/deliverable.tar.gz`,
        `artifacts/${G}/keep.md`,
        `artifacts/${G}/pinned.e1.tar.br`,
        `artifacts/${P}/backup.tar.gz`,
    ]);

    // A second dry run and confirm must report zero candidates and delete nothing.
    const secondDryRun = await purge.handler({ confirm: false });
    assert.equal(secondDryRun.dryRun, true);
    assert.equal(secondDryRun.orphanCount, 0);
    assert.deepEqual(secondDryRun.orphanIds, []);

    const deletedBeforeSecondConfirm = fake.deletedNames.length;
    const secondConfirm = await purge.handler({ confirm: true });
    assert.equal(secondConfirm.dryRun, false);
    assert.equal(secondConfirm.orphansDeleted, 0);
    assert.equal(secondConfirm.blobsDeleted, 0);
    assert.equal(fake.deletedNames.length, deletedBeforeSecondConfirm);
});

test("files in unknown folders ending in .tar.gz, .tar.br, or .meta.json stay untouched", async () => {
    const initial = [
        { name: "reports/monthly.tar.gz" },
        { name: "reports/x.e1.tar.br" },
        { name: "future/sub/a.tar.gz" },
        { name: "future/sub/a.meta.json" },
    ];
    const fake = createFakeContainer(initial);
    const { purge } = createTools(fake.blobStore, []);

    const result = await purge.handler({ confirm: true });
    assert.equal(result.orphansDeleted, 0);
    assert.deepEqual(fake.deletedNames, []);
    assert.deepEqual(fake.remainingNames(), initial.map((b) => b.name).sort());
});

test("dry run names the exact orphan session IDs that confirm: true then deletes", async () => {
    const fake = createFakeContainer([
        { name: "sess-live.tar.gz" },
        { name: "sess-live.meta.json" },
        { name: "artifacts/sess-live/backup.tar.gz", metadata: { pinned: "1" } },
        { name: "artifacts/sess-live/x.e1.tar.br" },
        { name: "sess-dead-state.tar.gz" },
        { name: "sess-dead-state.meta.json" },
        { name: "sess-dead-epoch.e1.tar.br" },
        { name: "artifacts/sess-dead-art/unpinned.tar.gz" },
        { name: "artifacts/sess-pinned-only/backup.tar.gz", metadata: { pinned: "1" } },
        { name: "reports/keep-me.tar.gz" },
    ]);
    const { purge } = createTools(fake.blobStore, ["sess-live"]);

    const dryRun = await purge.handler({});
    assert.equal(dryRun.dryRun, true);
    assert.equal(dryRun.orphanCount, 3);
    assert.deepEqual([...dryRun.orphanIds].sort(), [
        "sess-dead-art",
        "sess-dead-epoch",
        "sess-dead-state",
    ]);
    assert.deepEqual(fake.deletedNames, [], "dry run must not delete any blobs");

    const confirmRes = await purge.handler({ confirm: true });
    assert.equal(confirmRes.dryRun, false);
    assert.equal(confirmRes.orphansDeleted, dryRun.orphanCount);
    assert.deepEqual([...fake.deletedNames].sort(), [
        "artifacts/sess-dead-art/unpinned.tar.gz",
        "sess-dead-epoch.e1.tar.br",
        "sess-dead-state.meta.json",
        "sess-dead-state.tar.gz",
    ]);
    assert.deepEqual(fake.remainingNames(), [
        "artifacts/sess-live/backup.tar.gz",
        "artifacts/sess-live/x.e1.tar.br",
        "artifacts/sess-pinned-only/backup.tar.gz",
        "reports/keep-me.tar.gz",
        "sess-live.meta.json",
        "sess-live.tar.gz",
    ]);

    const afterDryRun = await purge.handler({});
    assert.equal(afterDryRun.orphanCount, 0);
    assert.deepEqual(afterDryRun.orphanIds, []);
});

test("other blobs sharing a prefix with an orphan session survive confirm: true", async () => {
    const fake = createFakeContainer([
        { name: "s1.tar.gz" },
        { name: "artifacts/s1/" },
        { name: "artifacts/s1" },
        { name: "artifacts/s1.tar.gz" },
        { name: "s1.e1.weird.tar.br" },
        { name: "s1.tar.br" },
        { name: "reports/s1.tar.gz" },
        { name: "foo.example.tar.gz" },
        { name: "foo.example.e1.tar.br" },
    ]);
    const { purge } = createTools(fake.blobStore, []);

    const dryRun = await purge.handler({});
    assert.deepEqual([...dryRun.orphanIds].sort(), ["foo.example", "s1"]);

    const confirmRes = await purge.handler({ confirm: true });
    assert.equal(confirmRes.orphansDeleted, 2);
    assert.deepEqual([...fake.deletedNames].sort(), [
        "artifacts/s1/",
        "foo.example.tar.gz",
        "s1.tar.gz",
    ]);
    for (const deleted of fake.deletedNames) {
        assert.notEqual(
            resourcemgrTools.classifyBlobName(deleted).kind,
            "other",
            `confirm: true must never delete a blob classified as other: ${deleted}`,
        );
    }
    assert.deepEqual(fake.remainingNames(), [
        "artifacts/s1",
        "artifacts/s1.tar.gz",
        "foo.example.e1.tar.br",
        "reports/s1.tar.gz",
        "s1.e1.weird.tar.br",
        "s1.tar.br",
    ]);
});

test("get_storage_stats preserves counts for existing shapes (including dotted .e IDs) and classifies unknown folders as other", async () => {
    const MB = 1024 * 1024;
    const fake = createFakeContainer([
        { name: "sess-live.tar.gz", size: 2 * MB },
        { name: "sess-live.meta.json", size: 1 * MB },
        { name: "sess-live.e1.tar.br", size: 3 * MB },
        { name: "artifacts/sess-live/report.md", size: 1 * MB },
        { name: "artifacts/sess-live/backup.tar.gz", size: 1 * MB },
        { name: "artifacts/sess-live/x.e1.tar.br", size: 1 * MB },
        { name: "sess-dead.tar.gz", size: 2 * MB },
        { name: "misc.txt", size: 1 * MB },
        { name: "reports/monthly.tar.gz", size: 4 * MB },
        { name: "reports/x.e1.tar.br", size: 2 * MB },
        { name: "reports/info.meta.json", size: 1 * MB },
    ]);
    const { stats } = createTools(fake.blobStore, ["sess-live"]);

    const res = await stats.handler({ detectOrphans: true });
    assert.equal(res.totalBlobs, 11);
    assert.equal(res.totalSizeMB, 19);
    assert.deepEqual(res.byType, {
        sessionState: { count: 3, sizeMB: 7 },
        metadata: { count: 1, sizeMB: 1 },
        artifacts: { count: 3, sizeMB: 3 },
        other: { count: 4, sizeMB: 8 },
    });
    assert.equal(res.uniqueSessionIds, 2);
    assert.equal(res.orphanedBlobs, 1);

    // Preserve exact origin/main stats for an existing dotted session ID containing ".e".
    const dotted = createFakeContainer([{ name: "foo.example.e1.tar.br", size: 2 * MB }]);
    const dottedTools = createTools(dotted.blobStore, []);
    const dottedStats = await dottedTools.stats.handler({ detectOrphans: true });
    assert.equal(dottedStats.totalBlobs, 1);
    assert.equal(dottedStats.byType.other.count, 1);
    assert.equal(dottedStats.byType.sessionState.count, 0);
    assert.equal(dottedStats.uniqueSessionIds, 0);
    assert.equal(dottedStats.orphanedBlobs, 0);

    // Preserve exact origin/main stats for caller-supplied IDs embedding ".tar.gz" or ".meta.json",
    // without using a misattributed ID for deletion.
    const embTar = createFakeContainer([
        { name: "job.tar.gz.old.tar.gz", size: 2 * MB },
        { name: "job.tar.gz.old.meta.json", size: 1 * MB },
    ]);
    const embTarTools = createTools(embTar.blobStore, ["job.tar.gz.old"]);
    const embTarStats = await embTarTools.stats.handler({ detectOrphans: true });
    assert.equal(embTarStats.byType.sessionState.count, 1);
    assert.equal(embTarStats.byType.metadata.count, 1);
    assert.equal(embTarStats.uniqueSessionIds, 2);
    assert.equal(embTarStats.orphanedBlobs, 1);
    const embTarPurge = await embTarTools.purge.handler({ confirm: true });
    assert.equal(embTarPurge.orphansDeleted, 0);
    assert.deepEqual(embTar.deletedNames, []);

    const embMeta = createFakeContainer([
        { name: "job.meta.json.old.tar.gz", size: 2 * MB },
        { name: "job.meta.json.old.meta.json", size: 1 * MB },
    ]);
    const embMetaTools = createTools(embMeta.blobStore, ["job.meta.json.old"]);
    const embMetaStats = await embMetaTools.stats.handler({ detectOrphans: true });
    assert.equal(embMetaStats.byType.sessionState.count, 1);
    assert.equal(embMetaStats.byType.metadata.count, 1);
    assert.equal(embMetaStats.uniqueSessionIds, 2);
    assert.equal(embMetaStats.orphanedBlobs, 1);
});

test("classifyBlobName matches origin/main stats and cleanup deletion boundaries", () => {
    assert.equal(typeof resourcemgrTools.classifyBlobName, "function");
    const { classifyBlobName } = resourcemgrTools;

    assert.deepEqual(classifyBlobName("s1.tar.gz"), { kind: "sessionState", sessionId: "s1" });
    assert.deepEqual(classifyBlobName("s1.meta.json"), { kind: "metadata", sessionId: "s1" });
    assert.deepEqual(classifyBlobName("s1.e1.tar.br"), { kind: "epochSnapshot", sessionId: "s1" });
    assert.deepEqual(classifyBlobName("s1.e2.v4.tar.br"), { kind: "epochSnapshot", sessionId: "s1" });
    assert.deepEqual(classifyBlobName("artifacts/s1/report.md"), { kind: "artifact", sessionId: "s1" });
    assert.deepEqual(classifyBlobName("artifacts/s1/backup.tar.gz"), { kind: "artifact", sessionId: "s1" });
    assert.deepEqual(classifyBlobName("artifacts/s1/x.e1.tar.br"), { kind: "artifact", sessionId: "s1" });
    assert.deepEqual(classifyBlobName("artifacts/s1/"), { kind: "artifact", sessionId: "s1" });

    for (const otherName of [
        "reports/monthly.tar.gz",
        "reports/x.e1.tar.br",
        "reports/info.meta.json",
        "a/b/c.tar.gz",
        "artifacts/",
        "artifacts//report.md",
        "artifacts/s1",
        "artifacts/stray.tar.gz",
        ".tar.gz",
        ".meta.json",
        ".e1.tar.br",
        "s1.tar.br",
        "s1.e1.weird.tar.br",
        "foo.example.e1.tar.br",
        "readme.txt",
    ]) {
        assert.deepEqual(classifyBlobName(otherName), { kind: "other" }, `expected other for ${otherName}`);
    }
});
