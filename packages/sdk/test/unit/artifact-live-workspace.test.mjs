import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createArtifactTools } from "../../dist/artifact-tools.js";
import { ManagedSession } from "../../dist/managed-session.js";
import { FilesystemArtifactStore } from "../../dist/session-store.js";

const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

function makeHarness({ publishLive } = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ps-art-live-ws-"));
    const store = new FilesystemArtifactStore(path.join(root, "store"));
    const published = [];
    const catalog = publishLive === undefined
        ? {
            publishLive: async (sessionId, topic, input, updatedBy) => {
                published.push({ sessionId, topic, input, updatedBy });
                return { seq: published.length, sizeBytes: 64, payload: input.patch || {} };
            },
        }
        : { publishLive };
    const tools = createArtifactTools({ blobStore: store, catalog });
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    const call = async (name, params, context = { durableSessionId: "sess-1" }) =>
        JSON.parse(String(await byName[name].handler(params, context)));
    return {
        root,
        store,
        published,
        call,
        cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
    };
}

test("write_artifact publishes artifacts live patch for content, fromFile, and fromArtifact", async () => {
    const h = makeHarness();
    try {
        const inlineRes = await h.call("write_artifact", { filename: "overview.md", content: "# Overview\n" });
        assert.equal(inlineRes.success, true);

        const srcFile = path.join(h.root, "notes.md");
        fs.writeFileSync(srcFile, "from file body\n", "utf8");
        const fileRes = await h.call("write_artifact", { fromFile: srcFile, filename: "from-file.md" });
        assert.equal(fileRes.success, true);

        const copyRes = await h.call("write_artifact", {
            fromArtifact: { sessionId: "sess-1", filename: "overview.md", expectedSha256: inlineRes.sha256 },
            filename: "copied.md",
        });
        assert.equal(copyRes.success, true);

        assert.deepEqual(h.published, [
            {
                sessionId: "sess-1",
                topic: "artifacts",
                input: { patch: { "overview.md": inlineRes.sha256 } },
                updatedBy: "artifact-store",
            },
            {
                sessionId: "sess-1",
                topic: "artifacts",
                input: { patch: { "from-file.md": fileRes.sha256 } },
                updatedBy: "artifact-store",
            },
            {
                sessionId: "sess-1",
                topic: "artifacts",
                input: { patch: { "copied.md": copyRes.sha256 } },
                updatedBy: "artifact-store",
            },
        ]);
    } finally {
        h.cleanup();
    }
});

test("write_artifact skips live publish for reserved canvas shells, owner-only files, and sha mismatch", async () => {
    const h = makeHarness();
    try {
        for (const name of ["canvas.html", "canvas2.html", "canvas10.html", "CANVAS.HTML"]) {
            const res = await h.call("write_artifact", { filename: name, content: "<html></html>" });
            assert.equal(res.success, true);
        }
        const ownerOnly = await h.call("write_artifact", {
            filename: "base-instructions-0123456789abcdef.md",
            content: "secret",
        });
        assert.equal(ownerOnly.error, "ARTIFACT_OWNER_ONLY");

        const seed = await h.call("write_artifact", { filename: "seed.txt", content: "v1" });
        assert.equal(seed.success, true);
        assert.equal(h.published.length, 1);

        const badCopy = await h.call("write_artifact", {
            fromArtifact: { sessionId: "sess-1", filename: "seed.txt", expectedSha256: "0".repeat(64) },
            filename: "bad-copy.txt",
        });
        assert.equal(badCopy.error, "SHA_MISMATCH");
        assert.equal(h.published.length, 1, "mismatch must not publish a live update");
    } finally {
        h.cleanup();
    }
});

test("fromArtifact with a wrong expectedSha256 keeps an existing pinned destination and announces nothing", async () => {
    const h = makeHarness();
    try {
        assert.equal((await h.call("write_artifact", { filename: "source.md", content: "# Source v2\n" })).success, true);
        const kept = await h.call("write_artifact", { filename: "copy.md", content: "# Kept\n", pin: true });
        assert.equal(kept.success, true);
        h.published.length = 0;

        for (const expectedSha256 of ["0".repeat(64), `${sha(Buffer.from("# Source v2\n"))} `, "   "]) {
            const res = await h.call("write_artifact", {
                fromArtifact: { sessionId: "sess-1", filename: "source.md", expectedSha256 },
                filename: "copy.md",
            });
            assert.equal(res.error, "SHA_MISMATCH", JSON.stringify(expectedSha256));
            assert.match(res.message, /Nothing was copied/);
            assert.match(res.hint, /read_artifact\(\{metaOnly: true\}\)/);
            const meta = await h.store.statArtifact("sess-1", "copy.md");
            assert.equal(meta.sha256, kept.sha256, "the destination keeps its bytes");
            assert.equal(meta.pinned, true, "the destination stays pinned");
            assert.deepEqual(h.published, [], "a refused copy is never announced");
        }
    } finally {
        h.cleanup();
    }
});

test("fromArtifact through a store that ignores expectedSha256 answers SHA_MISMATCH, keeps the copy and announces nothing", async () => {
    const h = makeHarness();
    try {
        assert.equal((await h.call("write_artifact", { filename: "source.md", content: "# Source\n" })).success, true);
        const blobStore = Object.create(h.store);
        blobStore.copyArtifact = (from, fromName, to, toName, { expectedSha256: _ignored, ...opts } = {}) =>
            h.store.copyArtifact(from, fromName, to, toName, opts);
        const published = [];
        const tools = createArtifactTools({ blobStore, catalog: { publishLive: async (...args) => { published.push(args); return {}; } } });
        const write = tools.find((t) => t.name === "write_artifact");
        const res = JSON.parse(String(await write.handler({
            fromArtifact: { sessionId: "sess-1", filename: "source.md", expectedSha256: "0".repeat(64) },
            filename: "copy.md",
        }, { durableSessionId: "sess-1" })));
        assert.equal(res.error, "SHA_MISMATCH");
        assert.match(res.message, /did not check the digest/);
        assert.equal((await h.store.statArtifact("sess-1", "copy.md")).sha256, sha(Buffer.from("# Source\n")), "the copy is not deleted");
        assert.deepEqual(published, []);
    } finally {
        h.cleanup();
    }
});

test("write_artifact swallows publishLive rejection and synchronous errors", async () => {
    const attempts = [];
    const hReject = makeHarness({
        publishLive: async (sessionId, topic, input) => {
            attempts.push({ how: "reject", topic, input });
            throw new Error("live_state unavailable");
        },
    });
    const hThrow = makeHarness({
        publishLive: (sessionId, topic, input) => {
            attempts.push({ how: "throw", topic, input });
            throw new Error("sync failure");
        },
    });
    try {
        const r1 = await hReject.call("write_artifact", { filename: "a.md", content: "hello" });
        assert.equal(r1.success, true);
        assert.equal(r1.sha256, sha(Buffer.from("hello")));

        const r2 = await hThrow.call("write_artifact", { filename: "b.md", content: "world" });
        assert.equal(r2.success, true);
        assert.equal(r2.sha256, sha(Buffer.from("world")));

        assert.deepEqual(attempts, [
            { how: "reject", topic: "artifacts", input: { patch: { "a.md": r1.sha256 } } },
            { how: "throw", topic: "artifacts", input: { patch: { "b.md": r2.sha256 } } },
        ], "both failing publishers were called");
    } finally {
        hReject.cleanup();
        hThrow.cleanup();
    }
});

test("fromFile and toFile allow calling session attached workspace roots and block outside roots and symlinks", async () => {
    const h = makeHarness();
    const prevRoots = process.env.PILOTSWARM_ARTIFACT_FILE_ROOTS;
    const jailDir = path.join(h.root, "default-jail");
    const wsWork = path.join(h.root, "ws-work");
    const wsExtra = path.join(h.root, "ws-extra");
    const outside = path.join(h.root, "outside");
    fs.mkdirSync(jailDir, { recursive: true });
    fs.mkdirSync(path.join(wsWork, "report"), { recursive: true });
    fs.mkdirSync(wsExtra, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });

    const workFile = path.join(wsWork, "report", "overview.md");
    const extraFile = path.join(wsExtra, "shared.md");
    const outsideFile = path.join(outside, "secret.txt");
    fs.writeFileSync(workFile, "# Work Overview\n", "utf8");
    fs.writeFileSync(extraFile, "# Shared Extra\n", "utf8");
    fs.writeFileSync(outsideFile, "do not read\n", "utf8");

    const escapingLink = path.join(wsWork, "escape.txt");
    fs.symlinkSync(outsideFile, escapingLink);

    process.env.PILOTSWARM_ARTIFACT_FILE_ROOTS = jailDir;
    try {
        // Without workspace roots, wsWork is rejected by the configured jail.
        const deniedNoCtx = await h.call("write_artifact", { fromFile: workFile, filename: "denied.md" });
        assert.equal(deniedNoCtx.error, "PATH_OUTSIDE_WORKDIR");

        const ctx = {
            durableSessionId: "sess-1",
            workingDirectory: wsWork,
            workspaceFileRoots: [wsWork, wsExtra],
        };

        // Absolute path inside attached working folder succeeds.
        const okWork = await h.call("write_artifact", { fromFile: workFile, filename: "work.md" }, ctx);
        assert.equal(okWork.success, true);
        assert.equal(okWork.sha256, sha(Buffer.from("# Work Overview\n")));

        // Absolute path inside extra attached folder succeeds.
        const okExtra = await h.call("write_artifact", { fromFile: extraFile, filename: "extra.md" }, ctx);
        assert.equal(okExtra.success, true);

        // Paths outside session roots remain refused.
        const deniedOutside = await h.call("write_artifact", { fromFile: outsideFile, filename: "bad.txt" }, ctx);
        assert.equal(deniedOutside.error, "PATH_OUTSIDE_WORKDIR");

        // Symlink inside workspace pointing outside remains refused.
        const deniedSymlink = await h.call("write_artifact", { fromFile: escapingLink, filename: "sym.txt" }, ctx);
        assert.equal(deniedSymlink.error, "PATH_OUTSIDE_WORKDIR");

        // read_artifact toFile inside session workspace (absolute and relative) succeeds.
        const destAbs = path.join(wsExtra, "pulled.md");
        const readAbs = await h.call("read_artifact", { sessionId: "sess-1", filename: "work.md", toFile: destAbs }, ctx);
        assert.equal(readAbs.success, true);
        assert.equal(fs.readFileSync(destAbs, "utf8"), "# Work Overview\n");

        const destNested = path.join(wsWork, "out", "pulled.md");
        const readNested = await h.call("read_artifact", { sessionId: "sess-1", filename: "work.md", toFile: destNested }, ctx);
        assert.equal(readNested.success, true);
        assert.equal(fs.readFileSync(destNested, "utf8"), "# Work Overview\n");

        // read_artifact toFile outside roots or via escaping leaf symlink is refused.
        const readOutside = await h.call("read_artifact", {
            sessionId: "sess-1",
            filename: "work.md",
            toFile: path.join(outside, "pwn.md"),
        }, ctx);
        assert.equal(readOutside.error, "PATH_OUTSIDE_WORKDIR");

        const readLeafSymlink = await h.call("read_artifact", {
            sessionId: "sess-1",
            filename: "work.md",
            toFile: escapingLink,
        }, ctx);
        assert.equal(readLeafSymlink.error, "PATH_OUTSIDE_WORKDIR");
        assert.equal(fs.readFileSync(outsideFile, "utf8"), "do not read\n", "outside file must remain untouched");

        // A dangling link inside the workspace would create its target outside: refused.
        const dangling = path.join(wsWork, "dangling.md");
        fs.symlinkSync(path.join(outside, "created.md"), dangling);
        const readDangling = await h.call("read_artifact", { sessionId: "sess-1", filename: "work.md", toFile: dangling }, ctx);
        assert.equal(readDangling.error, "PATH_OUTSIDE_WORKDIR");
        assert.equal(fs.existsSync(path.join(outside, "created.md")), false);

        // A filesystem root or a relative path is never taken as a session folder.
        const rootCtx = { durableSessionId: "sess-1", workingDirectory: "/", workspaceFileRoots: ["/", "relative/dir"] };
        const deniedRoot = await h.call("write_artifact", { fromFile: outsideFile, filename: "root.txt" }, rootCtx);
        assert.equal(deniedRoot.error, "PATH_OUTSIDE_WORKDIR");
    } finally {
        if (prevRoots === undefined) delete process.env.PILOTSWARM_ARTIFACT_FILE_ROOTS;
        else process.env.PILOTSWARM_ARTIFACT_FILE_ROOTS = prevRoots;
        h.cleanup();
    }
});

test("toFile through a link inside a session folder answers the link and creates a missing target", async () => {
    const h = makeHarness();
    const prevRoots = process.env.PILOTSWARM_ARTIFACT_FILE_ROOTS;
    // The configured root is elsewhere: only the session folder admits these paths.
    const configured = fs.realpathSync(fs.mkdtempSync(path.join(h.root, "configured-")));
    const folder = fs.realpathSync(fs.mkdtempSync(path.join(h.root, "session-folder-")));
    process.env.PILOTSWARM_ARTIFACT_FILE_ROOTS = configured;
    const ctx = { durableSessionId: "sess-1", workspaceFileRoots: [folder] };
    try {
        const seed = await h.call("write_artifact", { filename: "doc.md", content: "# Doc\n" });
        assert.equal(seed.success, true);

        // A link to an existing file in the folder: written through, and the answer names the link as given.
        const target = path.join(folder, "target.md");
        fs.writeFileSync(target, "old\n", "utf8");
        const link = path.join(folder, "link.md");
        fs.symlinkSync(target, link);
        const viaLink = await h.call("read_artifact", { sessionId: "sess-1", filename: "doc.md", toFile: link }, ctx);
        assert.equal(viaLink.success, true);
        assert.equal(viaLink.path, link);
        assert.equal(fs.readFileSync(target, "utf8"), "# Doc\n");

        // A link to a file not yet there, in the folder: the write creates it.
        const pending = path.join(folder, "pending.md");
        const dangling = path.join(folder, "dangling.md");
        fs.symlinkSync(pending, dangling);
        const viaDangling = await h.call("read_artifact", { sessionId: "sess-1", filename: "doc.md", toFile: dangling }, ctx);
        assert.equal(viaDangling.success, true);
        assert.equal(viaDangling.path, dangling);
        assert.equal(fs.readFileSync(pending, "utf8"), "# Doc\n");

        // A link in the folder that leads to the configured root is inside the jail too; one leading elsewhere is not.
        const toConfigured = path.join(folder, "to-configured.md");
        fs.symlinkSync(path.join(configured, "landed.md"), toConfigured);
        const viaConfigured = await h.call("read_artifact", { sessionId: "sess-1", filename: "doc.md", toFile: toConfigured }, ctx);
        assert.equal(viaConfigured.success, true);
        assert.equal(fs.readFileSync(path.join(configured, "landed.md"), "utf8"), "# Doc\n");
        const elsewhere = fs.mkdtempSync(path.join(h.root, "elsewhere-"));
        const out = path.join(folder, "out.md");
        fs.symlinkSync(path.join(elsewhere, "escaped.md"), out);
        const viaOut = await h.call("read_artifact", { sessionId: "sess-1", filename: "doc.md", toFile: out }, ctx);
        assert.equal(viaOut.error, "PATH_OUTSIDE_WORKDIR");
        assert.equal(fs.existsSync(path.join(elsewhere, "escaped.md")), false);
    } finally {
        if (prevRoots === undefined) delete process.env.PILOTSWARM_ARTIFACT_FILE_ROOTS;
        else process.env.PILOTSWARM_ARTIFACT_FILE_ROOTS = prevRoots;
        h.cleanup();
    }
});

/** The tools over `store`, whose download waits for `swap` to run before it answers. */
function toolsSwappingDuringDownload(store, swap) {
    const blobStore = Object.create(store);
    blobStore.downloadArtifact = async (sessionId, filename) => {
        const result = await store.downloadArtifact(sessionId, filename);
        await new Promise((resolve) => setImmediate(resolve));
        swap();
        return result;
    };
    const tools = createArtifactTools({ blobStore });
    const readArtifact = tools.find((t) => t.name === "read_artifact");
    return async (params, context) => JSON.parse(String(await readArtifact.handler(params, context)));
}

test("toFile is checked again after the download: a leaf swapped to an outside link is refused and the outside file is untouched", async () => {
    const h = makeHarness();
    const prevRoots = process.env.PILOTSWARM_ARTIFACT_FILE_ROOTS;
    const configured = fs.realpathSync(fs.mkdtempSync(path.join(h.root, "configured-")));
    const folder = fs.realpathSync(fs.mkdtempSync(path.join(h.root, "session-folder-")));
    const outside = fs.realpathSync(fs.mkdtempSync(path.join(h.root, "outside-")));
    process.env.PILOTSWARM_ARTIFACT_FILE_ROOTS = configured;
    const ctx = { durableSessionId: "sess-1", workspaceFileRoots: [folder] };
    try {
        assert.equal((await h.call("write_artifact", { filename: "doc.md", content: "# Doc\n" })).success, true);
        const victim = path.join(outside, "victim.txt");
        fs.writeFileSync(victim, "keep me\n", "utf8");
        const dest = path.join(folder, "pulled.md");
        fs.writeFileSync(dest, "before\n", "utf8");

        const read = toolsSwappingDuringDownload(h.store, () => {
            fs.rmSync(dest);
            fs.symlinkSync(victim, dest);
        });
        const res = await read({ sessionId: "sess-1", filename: "doc.md", toFile: dest }, ctx);
        assert.equal(res.error, "PATH_OUTSIDE_WORKDIR");
        assert.equal(fs.readFileSync(victim, "utf8"), "keep me\n", "the outside file must remain untouched");

        // Positive control: with nothing swapped, the same read writes the file and names the path as given.
        fs.rmSync(dest);
        const ok = await toolsSwappingDuringDownload(h.store, () => {})({ sessionId: "sess-1", filename: "doc.md", toFile: dest }, ctx);
        assert.equal(ok.success, true);
        assert.equal(ok.path, dest);
        assert.equal(fs.readFileSync(dest, "utf8"), "# Doc\n");
    } finally {
        if (prevRoots === undefined) delete process.env.PILOTSWARM_ARTIFACT_FILE_ROOTS;
        else process.env.PILOTSWARM_ARTIFACT_FILE_ROOTS = prevRoots;
        h.cleanup();
    }
});

test("toFile is checked again after the download: a parent folder swapped to an outside link is refused", async () => {
    const h = makeHarness();
    const prevRoots = process.env.PILOTSWARM_ARTIFACT_FILE_ROOTS;
    const configured = fs.realpathSync(fs.mkdtempSync(path.join(h.root, "configured-")));
    const folder = fs.realpathSync(fs.mkdtempSync(path.join(h.root, "session-folder-")));
    const outside = fs.realpathSync(fs.mkdtempSync(path.join(h.root, "outside-")));
    process.env.PILOTSWARM_ARTIFACT_FILE_ROOTS = configured;
    const ctx = { durableSessionId: "sess-1", workspaceFileRoots: [folder] };
    try {
        assert.equal((await h.call("write_artifact", { filename: "doc.md", content: "# Doc\n" })).success, true);
        const sub = path.join(folder, "sub");
        fs.mkdirSync(sub);
        const victim = path.join(outside, "pulled.md");
        fs.writeFileSync(victim, "keep me\n", "utf8");

        const read = toolsSwappingDuringDownload(h.store, () => {
            fs.rmSync(sub, { recursive: true });
            fs.symlinkSync(outside, sub);
        });
        const res = await read({ sessionId: "sess-1", filename: "doc.md", toFile: path.join(sub, "pulled.md") }, ctx);
        assert.equal(res.error, "PATH_OUTSIDE_WORKDIR");
        assert.equal(fs.readFileSync(victim, "utf8"), "keep me\n", "the outside file must remain untouched");
        assert.deepEqual(fs.readdirSync(outside), ["pulled.md"], "nothing is created outside");

        // A link inside the folder that stays inside is still written through, as before.
        const real = path.join(folder, "real");
        fs.mkdirSync(real);
        fs.symlinkSync(path.join(real, "real.txt"), path.join(folder, "link.txt"));
        const viaLink = await toolsSwappingDuringDownload(h.store, () => {})({ sessionId: "sess-1", filename: "doc.md", toFile: path.join(folder, "link.txt") }, ctx);
        assert.equal(viaLink.success, true);
        assert.equal(viaLink.path, path.join(folder, "link.txt"));
        assert.equal(fs.readFileSync(path.join(real, "real.txt"), "utf8"), "# Doc\n");
    } finally {
        if (prevRoots === undefined) delete process.env.PILOTSWARM_ARTIFACT_FILE_ROOTS;
        else process.env.PILOTSWARM_ARTIFACT_FILE_ROOTS = prevRoots;
        h.cleanup();
    }
});

test("toFile through a link whose target climbs out of a linked folder lands where the OS resolves it", async () => {
    const h = makeHarness();
    const prevRoots = process.env.PILOTSWARM_ARTIFACT_FILE_ROOTS;
    const configured = fs.realpathSync(fs.mkdtempSync(path.join(h.root, "configured-")));
    const ws = fs.realpathSync(fs.mkdtempSync(path.join(h.root, "session-folder-")));
    const outside = fs.realpathSync(fs.mkdtempSync(path.join(h.root, "outside-")));
    process.env.PILOTSWARM_ARTIFACT_FILE_ROOTS = configured;
    const ctx = { durableSessionId: "sess-1", workspaceFileRoots: [ws] };
    try {
        const seed = await h.call("write_artifact", { filename: "doc.md", content: "# Downloaded\n" });
        assert.equal(seed.success, true);
        fs.mkdirSync(path.join(ws, "releases", "v2"), { recursive: true });
        fs.writeFileSync(path.join(ws, "summary.md"), "TOP", "utf8");
        fs.writeFileSync(path.join(ws, "releases", "summary.md"), "OLD_RELEASE", "utf8");
        fs.symlinkSync("releases/v2", path.join(ws, "current"), process.platform === "win32" ? "dir" : undefined);
        fs.symlinkSync("current/../summary.md", path.join(ws, "report.md"));

        const res = await h.call("read_artifact", { sessionId: "sess-1", filename: "doc.md", toFile: path.join(ws, "report.md") }, ctx);
        assert.equal(res.success, true);
        assert.equal(res.path, path.join(ws, "report.md"));
        assert.equal(fs.readFileSync(path.join(ws, "report.md"), "utf8"), "# Downloaded\n", "reading the link gives the bytes written");
        if (process.platform === "win32") {
            // Windows NT collapses current\.. lexically in the reparse target to <ws>\summary.md.
            assert.equal(fs.readFileSync(path.join(ws, "summary.md"), "utf8"), "# Downloaded\n");
            assert.equal(fs.readFileSync(path.join(ws, "releases", "summary.md"), "utf8"), "OLD_RELEASE");
            // Because Windows collapses current\.. lexically, current\..\..\outside\escape.md leaves <ws> and must be refused.
            fs.writeFileSync(path.join(outside, "escape.md"), "UNTOUCHED", "utf8");
            fs.symlinkSync(`current/../../${path.basename(outside)}/escape.md`, path.join(ws, "escape.md"));
            const escaped = await h.call("read_artifact", { sessionId: "sess-1", filename: "doc.md", toFile: path.join(ws, "escape.md") }, ctx);
            assert.equal(escaped.error, "PATH_OUTSIDE_WORKDIR");
            assert.equal(fs.readFileSync(path.join(outside, "escape.md"), "utf8"), "UNTOUCHED");
        } else {
            // POSIX follows current -> releases/v2 first, so .. leaves releases/v2 for releases/summary.md.
            assert.equal(fs.readFileSync(path.join(ws, "summary.md"), "utf8"), "TOP", "the folder's own summary.md is untouched");
            assert.equal(fs.readFileSync(path.join(ws, "releases", "summary.md"), "utf8"), "# Downloaded\n");
        }
    } finally {
        if (prevRoots === undefined) delete process.env.PILOTSWARM_ARTIFACT_FILE_ROOTS;
        else process.env.PILOTSWARM_ARTIFACT_FILE_ROOTS = prevRoots;
        h.cleanup();
    }
});

test("toFile walks each component as the OS does: a file is not a folder, and .. follows platform link rules", async () => {
    const h = makeHarness();
    const prevRoots = process.env.PILOTSWARM_ARTIFACT_FILE_ROOTS;
    const configured = fs.realpathSync(fs.mkdtempSync(path.join(h.root, "configured-")));
    const ws = fs.realpathSync(fs.mkdtempSync(path.join(h.root, "session-folder-")));
    process.env.PILOTSWARM_ARTIFACT_FILE_ROOTS = configured;
    const ctx = { durableSessionId: "sess-1", workspaceFileRoots: [ws] };
    try {
        assert.equal((await h.call("write_artifact", { filename: "doc.md", content: "# Downloaded\n" })).success, true);
        fs.mkdirSync(path.join(ws, "releases", "v2"), { recursive: true });
        fs.writeFileSync(path.join(ws, "summary.md"), "UNTOUCHED", "utf8");
        fs.writeFileSync(path.join(ws, "plain.txt"), "a file, not a folder", "utf8");

        // A regular file as a parent component is never a folder on any OS.
        const underFile = await h.call("read_artifact", { sessionId: "sess-1", filename: "doc.md", toFile: path.join(ws, "plain.txt", "child.md") }, ctx);
        assert.equal(underFile.error, "PATH_OUTSIDE_WORKDIR");
        assert.match(underFile.message, /Not a directory/);
        assert.equal(fs.readFileSync(path.join(ws, "plain.txt"), "utf8"), "a file, not a folder");

        fs.symlinkSync("releases/v2", path.join(ws, "current"), process.platform === "win32" ? "dir" : undefined);

        if (process.platform === "win32") {
            // Win32 GetFullPathNameW collapses <ws>\current\..\summary.md lexically to <ws>\summary.md.
            const direct = await h.call("read_artifact", { sessionId: "sess-1", filename: "doc.md", toFile: `${ws}\\current\\..\\summary.md` }, ctx);
            assert.equal(direct.success, true);
            assert.equal(direct.path, path.join(ws, "summary.md"));
            assert.equal(fs.readFileSync(path.join(ws, "summary.md"), "utf8"), "# Downloaded\n");
        } else {
            // POSIX checks plain.txt before .. (ENOTDIR) and follows current -> releases/v2 before ..
            fs.symlinkSync("plain.txt/../summary.md", path.join(ws, "report.md"));
            const viaFile = await h.call("read_artifact", { sessionId: "sess-1", filename: "doc.md", toFile: path.join(ws, "report.md") }, ctx);
            assert.equal(viaFile.error, "PATH_OUTSIDE_WORKDIR");
            assert.match(viaFile.message, /Not a directory/);
            assert.equal(fs.readFileSync(path.join(ws, "summary.md"), "utf8"), "UNTOUCHED");

            const direct = await h.call("read_artifact", { sessionId: "sess-1", filename: "doc.md", toFile: `${ws}/current/../summary.md` }, ctx);
            assert.equal(direct.success, true);
            assert.equal(direct.path, path.join(ws, "releases", "summary.md"));
            assert.equal(fs.readFileSync(path.join(ws, "releases", "summary.md"), "utf8"), "# Downloaded\n");
            assert.equal(fs.readFileSync(path.join(ws, "summary.md"), "utf8"), "UNTOUCHED", "the folder's own summary.md is untouched");

            // On POSIX a backslash is part of a file name, not a separator.
            const named = path.join(ws, "a\\b.md");
            const res = await h.call("read_artifact", { sessionId: "sess-1", filename: "doc.md", toFile: named }, ctx);
            assert.equal(res.success, true);
            assert.equal(res.path, named);
            assert.equal(fs.readFileSync(named, "utf8"), "# Downloaded\n");
            assert.equal(fs.existsSync(path.join(ws, "a")), false, "no folder named a is made");
        }
    } finally {
        if (prevRoots === undefined) delete process.env.PILOTSWARM_ARTIFACT_FILE_ROOTS;
        else process.env.PILOTSWARM_ARTIFACT_FILE_ROOTS = prevRoots;
        h.cleanup();
    }
});

test("toFile ending in a separator names a folder and is refused, even when that folder does not exist yet", async () => {
    const h = makeHarness();
    const prevRoots = process.env.PILOTSWARM_ARTIFACT_FILE_ROOTS;
    const ws = fs.realpathSync(fs.mkdtempSync(path.join(h.root, "session-folder-")));
    process.env.PILOTSWARM_ARTIFACT_FILE_ROOTS = fs.realpathSync(fs.mkdtempSync(path.join(h.root, "configured-")));
    const ctx = { durableSessionId: "sess-1", workspaceFileRoots: [ws] };
    try {
        assert.equal((await h.call("write_artifact", { filename: "doc.md", content: "# Doc\n" })).success, true);
        const res = await h.call("read_artifact", { sessionId: "sess-1", filename: "doc.md", toFile: `${ws}/missing-dir/` }, ctx);
        assert.equal(res.error, "PATH_OUTSIDE_WORKDIR");
        assert.match(res.message, /directory path/);
        assert.deepEqual(fs.readdirSync(ws), [], "no file or folder is made");

        // A two-hop link whose first hop ends in a separator keeps that directory requirement across the second hop.
        fs.writeFileSync(path.join(ws, "summary.md"), "KEEP", "utf8");
        fs.mkdirSync(path.join(ws, "existing-dir"));
        const sep = path.sep;
        fs.symlinkSync("summary.md", path.join(ws, "hop-file"));
        fs.symlinkSync(`hop-file${sep}`, path.join(ws, "via-hop-file"), process.platform === "win32" ? "dir" : undefined);
        const hopFileRes = await h.call("read_artifact", { sessionId: "sess-1", filename: "doc.md", toFile: path.join(ws, "via-hop-file") }, ctx);
        assert.equal(hopFileRes.error, "PATH_OUTSIDE_WORKDIR");
        assert.equal(fs.readFileSync(path.join(ws, "summary.md"), "utf8"), "KEEP");

        fs.symlinkSync("missing-leaf.md", path.join(ws, "hop-missing"));
        fs.symlinkSync(`hop-missing${sep}`, path.join(ws, "via-hop-missing"), process.platform === "win32" ? "dir" : undefined);
        const hopMissingRes = await h.call("read_artifact", { sessionId: "sess-1", filename: "doc.md", toFile: path.join(ws, "via-hop-missing") }, ctx);
        assert.equal(hopMissingRes.error, "PATH_OUTSIDE_WORKDIR");
        assert.equal(fs.existsSync(path.join(ws, "missing-leaf.md")), false);

        fs.symlinkSync("existing-dir", path.join(ws, "hop-dir"), process.platform === "win32" ? "dir" : undefined);
        fs.symlinkSync(`hop-dir${sep}`, path.join(ws, "via-hop-dir"), process.platform === "win32" ? "dir" : undefined);
        const hopDirRes = await h.call("read_artifact", { sessionId: "sess-1", filename: "doc.md", toFile: path.join(ws, "via-hop-dir") }, ctx);
        assert.equal(hopDirRes.error, "PATH_OUTSIDE_WORKDIR");
        assert.match(hopDirRes.message, /directory path/);
    } finally {
        if (prevRoots === undefined) delete process.env.PILOTSWARM_ARTIFACT_FILE_ROOTS;
        else process.env.PILOTSWARM_ARTIFACT_FILE_ROOTS = prevRoots;
        h.cleanup();
    }
});

test("extra folders that set_session_workspace attaches in a turn take file paths at once; replaced and removed ones do not", async () => {
    const h = makeHarness();
    const prevRoots = process.env.PILOTSWARM_ARTIFACT_FILE_ROOTS;
    const made = (name) => fs.realpathSync(fs.mkdtempSync(path.join(h.root, `${name}-`)));
    const rootPath = made("root");
    const dirWork = made("work");
    const dirOldExtra = made("old-a");
    const dirShared = made("shared");
    const dirNewExtraA = made("new-a");
    const dirExtraB = made("b");
    const dirOutside = made("outside");
    const folderPaths = { "new-a": dirNewExtraA, b: dirExtraB };
    process.env.PILOTSWARM_ARTIFACT_FILE_ROOTS = made("configured");
    const checks = [];
    const controlToolBridge = {
        checkWorkspace: async ({ workspace, extras, skipWorkingFolder }) => {
            checks.push({ extras: [...extras].sort(), skipWorkingFolder });
            return { ok: true, extras: extras.map((name) => ({ name, path: folderPaths[workspace.extra[name].folder] })) };
        },
    };
    const cli = { abort: async () => {}, rpc: { tasks: { list: async () => ({ tasks: [] }) } } };
    const managed = new ManagedSession("sess-1", cli, {
        tools: createArtifactTools({ blobStore: h.store }),
        workspaceTools: true,
        workspace: { schema: 1, root: "r", folder: "work", extra: { "extra-a": { root: "r", folder: "old-a" } } },
        workspaceAttach: {
            root: "r",
            rootPath,
            path: dirWork,
            realPath: dirWork,
            extras: [
                { name: "extra-a", root: "r", folder: "old-a", rootPath, path: dirOldExtra, realPath: dirOldExtra, required: true },
                { name: "shared", root: "s", rootPath, path: dirShared, realPath: dirShared, required: false },
            ],
            defaultExtras: ["shared"],
        },
    });
    const turnState = { pendingActions: [], queuedActions: [], subAgents: [], session: null, waitThreshold: 30, stop: new AbortController() };
    managed.activeTurnState = turnState;
    const handlers = Object.fromEntries(managed.buildToolHandlers(turnState, { controlToolBridge }).map((tool) => [tool.name, tool.handler]));
    let calls = 0;
    const run = async (name, args) => String(await handlers[name](args, { toolCallId: `call-${++calls}` }));
    const fromFile = async (file) => JSON.parse(await run("write_artifact", { fromFile: file, filename: `${path.basename(path.dirname(file))}.md` }));
    const write = (dir, name) => {
        const file = path.join(dir, name);
        fs.writeFileSync(file, `# ${name}\n`, "utf8");
        return file;
    };
    try {
        const oldFile = write(dirOldExtra, "old.md");
        const sharedFile = write(dirShared, "note.md");
        const workFile = write(dirWork, "work.md");
        const reportFile = write(dirExtraB, "report.md");
        const secretFile = write(dirOutside, "secret.md");
        // Positive control: at the start of the turn the old extra folder is attached.
        assert.equal((await fromFile(oldFile)).success, true);

        const changed = await run("set_session_workspace", {
            extra: { "extra-a": { root: "r", folder: "new-a" }, "extra-b": { root: "r", folder: "b" } },
        });
        assert.match(changed, /Extra folders changed/);
        assert.deepEqual(checks, [{ extras: ["extra-a", "extra-b"], skipWorkingFolder: true }]);

        // The added and the replaced folder take paths in the same turn.
        const fromB = await fromFile(reportFile);
        assert.equal(fromB.success, true, JSON.stringify(fromB));
        const out = path.join(dirNewExtraA, "out.md");
        const toA = JSON.parse(await run("read_artifact", { sessionId: "sess-1", filename: fromB.filename, toFile: out }));
        assert.equal(toA.success, true, JSON.stringify(toA));
        assert.equal(fs.readFileSync(out, "utf8"), "# report.md\n");

        // The replaced folder's old path and an unrelated folder are refused; the working and default folders stay.
        assert.equal((await fromFile(oldFile)).error, "PATH_OUTSIDE_WORKDIR");
        assert.equal((await fromFile(secretFile)).error, "PATH_OUTSIDE_WORKDIR");
        assert.equal((await fromFile(sharedFile)).success, true);
        assert.equal((await fromFile(workFile)).success, true);

        // Removing extra-b in the same turn takes its path away at once.
        assert.match(await run("set_session_workspace", { extra: { "extra-b": null } }), /Removed: extra-b/);
        assert.equal((await fromFile(reportFile)).error, "PATH_OUTSIDE_WORKDIR");
        const refusedTo = JSON.parse(await run("read_artifact", { sessionId: "sess-1", filename: fromB.filename, toFile: path.join(dirExtraB, "again.md") }));
        assert.equal(refusedTo.error, "PATH_OUTSIDE_WORKDIR");
        assert.equal(fs.existsSync(path.join(dirExtraB, "again.md")), false);
        assert.equal((await fromFile(sharedFile)).success, true);
        assert.equal((await fromFile(path.join(dirNewExtraA, "out.md"))).success, true);
        assert.equal(checks.length, 1, "a removal attaches nothing");
    } finally {
        if (prevRoots === undefined) delete process.env.PILOTSWARM_ARTIFACT_FILE_ROOTS;
        else process.env.PILOTSWARM_ARTIFACT_FILE_ROOTS = prevRoots;
        h.cleanup();
    }
});

test("write_artifact logs a live row refused at its size cap and still succeeds", async () => {
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => { warnings.push(args.join(" ")); };
    const h = makeHarness({ publishLive: async () => ({ refused: true, currentSizeBytes: 262_100 }) });
    try {
        const res = await h.call("write_artifact", { filename: "big-map.md", content: "x" });
        assert.equal(res.success, true);
        assert.deepEqual(warnings, ["[artifact-live] live_state cap reached for session sess-1 (262100 bytes); skipped 'big-map.md'"]);
    } finally {
        console.warn = originalWarn;
        h.cleanup();
    }
});
