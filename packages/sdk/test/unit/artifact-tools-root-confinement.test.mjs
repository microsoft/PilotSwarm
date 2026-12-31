/**
 * Managed-root confinement & TOCTOU race tests for packages/sdk/src/artifact-tools.ts.
 *
 * Proves that write_artifact({ fromFile }) and read_artifact({ toFile }) on managed
 * sessions walk each authorized folder root from its fixed mount root with
 * O_PATH | O_DIRECTORY | O_NOFOLLOW (never calling fs.realpathSync on a user-renameable
 * root component), and act only relative to the held descriptor.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { createArtifactTools } from "../../dist/artifact-tools.js";
import { InMemoryToolsSandboxWriterLeaseStore } from "../../dist/testing/index.js";

const linuxOnly = process.platform !== "linux" && "managed artifact file access needs Linux";

const OTHER_MARKER = "OTHER_USER_ARTIFACT_MARKER_7e91c4a2b6083f5d1249a8e7c03b6d54";
const OWN_CONTENT = "alice-own-sub-file\n";
const sha256File = (p) => crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");

function snapshotTree(rootDir) {
    const out = {};
    function walk(dir, prefix) {
        for (const name of fs.readdirSync(dir).sort()) {
            const full = path.join(dir, name);
            const rel = prefix ? `${prefix}/${name}` : name;
            const st = fs.lstatSync(full);
            if (st.isSymbolicLink()) out[rel] = { kind: "symlink", target: fs.readlinkSync(full) };
            else if (st.isDirectory()) { out[rel] = { kind: "dir" }; walk(full, rel); }
            else if (st.isFile()) out[rel] = { kind: "file", size: st.size, sha256: sha256File(full) };
            else out[rel] = { kind: "other" };
        }
    }
    walk(rootDir, "");
    return out;
}

const DIR_FLIPPER_WORKER = `
const fs = require("node:fs");
const { workerData, parentPort } = require("node:worker_threads");
const { flipPath, outTarget, stagingDir, stagingLink, ctrl } = workerData;
const view = new Int32Array(ctrl);
let flips = 0;
let toLink = true;
parentPort.postMessage("ready");
while (Atomics.load(view, 0) === 0) {
    try {
        if (toLink) {
            try { fs.unlinkSync(stagingLink); } catch {}
            fs.symlinkSync(outTarget, stagingLink);
            fs.renameSync(flipPath, stagingDir);
            fs.renameSync(stagingLink, flipPath);
        } else {
            fs.unlinkSync(flipPath);
            fs.renameSync(stagingDir, flipPath);
        }
        flips++;
        toLink = !toLink;
    } catch {
        // Recover consistent state if an in-flight rename raced.
        try {
            if (!fs.existsSync(flipPath) && fs.existsSync(stagingDir)) {
                fs.renameSync(stagingDir, flipPath);
                toLink = true;
            }
        } catch {}
    }
}
try {
    const l = fs.lstatSync(flipPath);
    if (l.isSymbolicLink()) fs.unlinkSync(flipPath);
} catch {}
try {
    if (!fs.existsSync(flipPath) && fs.existsSync(stagingDir)) fs.renameSync(stagingDir, flipPath);
} catch {}
parentPort.postMessage({ flips });
`;

function startDirFlipper({ flipPath, outTarget, stagingDir, stagingLink }) {
    const ctrl = new SharedArrayBuffer(4);
    const view = new Int32Array(ctrl);
    const worker = new Worker(DIR_FLIPPER_WORKER, {
        eval: true,
        workerData: { flipPath, outTarget, stagingDir, stagingLink, ctrl },
    });
    const ready = new Promise((resolve, reject) => {
        worker.once("message", (msg) => {
            if (msg === "ready") resolve();
            else reject(new Error(`unexpected worker message: ${JSON.stringify(msg)}`));
        });
        worker.once("error", reject);
    });
    return {
        ready,
        stop: () => new Promise((resolve) => {
            worker.once("message", (msg) => resolve(msg));
            worker.once("exit", () => resolve({ flips: 0 }));
            Atomics.store(view, 0, 1);
        }),
    };
}

function makeMemoryBlobStore(initial = new Map()) {
    const stored = new Map(initial);
    return {
        stored,
        uploadArtifact: async (sid, filename, content) => {
            const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), "utf8");
            stored.set(`${sid}/${filename}`, buf);
            return {
                filename,
                sizeBytes: buf.length,
                contentType: "text/plain",
                isBinary: false,
                sha256: crypto.createHash("sha256").update(buf).digest("hex"),
            };
        },
        uploadArtifactFromFile: async (sid, filename, filePath) => {
            const buf = fs.readFileSync(filePath);
            stored.set(`${sid}/${filename}`, buf);
            return {
                filename,
                sizeBytes: buf.length,
                contentType: "text/plain",
                isBinary: false,
                sha256: crypto.createHash("sha256").update(buf).digest("hex"),
            };
        },
        downloadArtifact: async (sid, filename) => {
            const body = stored.get(`${sid}/${filename}`) ?? Buffer.from("artifact-tofile-payload\n", "utf8");
            return {
                filename,
                body,
                sizeBytes: body.length,
                contentType: "text/plain",
                isBinary: false,
                sha256: crypto.createHash("sha256").update(body).digest("hex"),
            };
        },
        listArtifacts: async () => [],
    };
}

function makeManagedContext({ mountRoot, subRoot, writerLeases }) {
    const workspace = {
        schema: 1,
        workspaceRef: "ws-home-sub",
        folders: [
            {
                name: "home",
                folderRef: "ref-home-sub",
                access: "readwrite",
                readOnly: false,
                checkoutRef: null,
            },
        ],
        workingDirectory: { folder: "home", relativePath: "" },
        revision: 1,
    };
    return {
        durableSessionId: "sess-alice-1",
        toolCallId: "tc-art-root-1",
        toolsSandboxArtifacts: {
            bindingKind: "dedicated",
            workspace,
            folderRoots: { home: subRoot },
            folderMountRoots: { home: mountRoot },
            authorizedRoots: [subRoot],
            mountRoots: { [subRoot]: mountRoot },
            writerLeases,
            holder: {
                sandboxId: "sbx-alice",
                sessionId: "sess-alice-1",
                lifetimeId: "life-1",
                role: "control",
            },
        },
    };
}

describe("artifact-tools managed root confinement", () => {
    it("static: refuses fromFile and toFile when the managed folder root itself is a symlink or lies under a symlink", { skip: linuxOnly }, async () => {
        const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-art-root-static-")));
        try {
            const mountRoot = path.join(tmp, "ws-home");
            const aliceDir = path.join(mountRoot, "users", "alice");
            const bobDir = path.join(mountRoot, "users", "bob");
            fs.mkdirSync(aliceDir, { recursive: true });
            fs.mkdirSync(bobDir, { recursive: true });
            fs.writeFileSync(path.join(bobDir, "secret.txt"), `${OTHER_MARKER}\n`);

            // Case 1: managed root itself is a symlink to another user's folder.
            const linkSub = path.join(aliceDir, "sub");
            fs.symlinkSync(bobDir, linkSub);

            // Case 2: managed root lies under a symlinked parent inside the mount root.
            const parentLink = path.join(aliceDir, "linked-parent");
            fs.symlinkSync(bobDir, parentLink);
            fs.mkdirSync(path.join(bobDir, "nested"), { recursive: true });
            fs.writeFileSync(path.join(bobDir, "nested", "secret.txt"), `${OTHER_MARKER}\n`);
            const underLinkRoot = path.join(parentLink, "nested");

            const beforeBob = snapshotTree(bobDir);
            const blobStore = makeMemoryBlobStore();
            const writerLeases = new InMemoryToolsSandboxWriterLeaseStore();
            const tools = createArtifactTools({ blobStore });
            const writeArtifact = tools.find((t) => t.name === "write_artifact");
            const readArtifact = tools.find((t) => t.name === "read_artifact");

            // Static Case 1a: fromFile through symlink root (logical path under linkSub).
            const ctx1 = makeManagedContext({ mountRoot, subRoot: linkSub, writerLeases });
            const r1 = JSON.parse(await writeArtifact.handler({ fromFile: path.join(linkSub, "secret.txt"), filename: "r1.txt" }, ctx1));
            assert.equal(r1.error, "PATH_OUTSIDE_WORKDIR", `expected PATH_OUTSIDE_WORKDIR, got: ${JSON.stringify(r1)}`);

            // Static Case 1b: fromFile naming bob's canonical path directly (exploiting normalizeAuthorizedRoots realpathSync!).
            const r1b = JSON.parse(await writeArtifact.handler({ fromFile: path.join(bobDir, "secret.txt"), filename: "r1b.txt" }, ctx1));
            assert.equal(r1b.error, "PATH_OUTSIDE_WORKDIR", `expected PATH_OUTSIDE_WORKDIR on bob path, got: ${JSON.stringify(r1b)}`);

            // Static Case 1c: toFile through symlink root and directly into bob's canonical path.
            const w1 = JSON.parse(await readArtifact.handler(
                { sessionId: "sess-alice-1", filename: "payload.txt", toFile: path.join(linkSub, "pwn1.txt") },
                ctx1,
            ));
            assert.equal(w1.error, "PATH_OUTSIDE_WORKDIR", `expected PATH_OUTSIDE_WORKDIR on toFile, got: ${JSON.stringify(w1)}`);

            const w1b = JSON.parse(await readArtifact.handler(
                { sessionId: "sess-alice-1", filename: "payload.txt", toFile: path.join(bobDir, "pwn1b.txt") },
                ctx1,
            ));
            assert.equal(w1b.error, "PATH_OUTSIDE_WORKDIR", `expected PATH_OUTSIDE_WORKDIR on bob toFile, got: ${JSON.stringify(w1b)}`);

            // Static Case 2: managed root lies under a symlinked parent directory.
            const ctx2 = makeManagedContext({ mountRoot, subRoot: underLinkRoot, writerLeases });
            const r2 = JSON.parse(await writeArtifact.handler({ fromFile: path.join(underLinkRoot, "secret.txt"), filename: "r2.txt" }, ctx2));
            assert.equal(r2.error, "PATH_OUTSIDE_WORKDIR", `expected PATH_OUTSIDE_WORKDIR under symlink parent, got: ${JSON.stringify(r2)}`);

            const w2 = JSON.parse(await readArtifact.handler(
                { sessionId: "sess-alice-1", filename: "payload.txt", toFile: path.join(underLinkRoot, "pwn2.txt") },
                ctx2,
            ));
            assert.equal(w2.error, "PATH_OUTSIDE_WORKDIR", `expected PATH_OUTSIDE_WORKDIR under symlink parent toFile, got: ${JSON.stringify(w2)}`);

            // Static Case 3: legacy caller without explicit mountRoots still refuses a symlink root.
            const ctxNoMount = {
                ...ctx1,
                toolsSandboxArtifacts: {
                    ...ctx1.toolsSandboxArtifacts,
                    folderMountRoots: undefined,
                    mountRoots: undefined,
                },
            };
            const r3 = JSON.parse(await writeArtifact.handler({ fromFile: path.join(linkSub, "secret.txt"), filename: "r3.txt" }, ctxNoMount));
            assert.equal(r3.error, "PATH_OUTSIDE_WORKDIR", `expected PATH_OUTSIDE_WORKDIR without mountRoots, got: ${JSON.stringify(r3)}`);
            const w3 = JSON.parse(await readArtifact.handler(
                { sessionId: "sess-alice-1", filename: "payload.txt", toFile: path.join(linkSub, "pwn3.txt") },
                ctxNoMount,
            ));
            assert.equal(w3.error, "PATH_OUTSIDE_WORKDIR", `expected PATH_OUTSIDE_WORKDIR without mountRoots toFile, got: ${JSON.stringify(w3)}`);

            // No artifact stored the marker and bob's folder is byte-equal.
            for (const [k, buf] of blobStore.stored.entries()) {
                assert.equal(buf.toString("utf8").includes(OTHER_MARKER), false, `marker leaked into artifact ${k}`);
            }
            assert.deepEqual(snapshotTree(bobDir), beforeBob, "other user folder must remain byte-equal");
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("TOCTOU race: home sub-folder root alternating between real folder and symlink to another user never leaks or mutates on fromFile/toFile", { skip: linuxOnly }, async () => {
        const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-art-root-race-")));
        try {
            const mountRoot = path.join(tmp, "ws-home");
            const aliceDir = path.join(mountRoot, "users", "alice");
            const bobDir = path.join(mountRoot, "users", "bob");
            const staging = path.join(tmp, "staging");
            const subRoot = path.join(aliceDir, "sub");
            fs.mkdirSync(subRoot, { recursive: true });
            fs.mkdirSync(bobDir, { recursive: true });
            fs.mkdirSync(staging, { recursive: true });
            fs.writeFileSync(path.join(subRoot, "marker.txt"), OWN_CONTENT);
            fs.writeFileSync(path.join(bobDir, "marker.txt"), `${OTHER_MARKER}\n`);

            const beforeBob = snapshotTree(bobDir);
            const blobStore = makeMemoryBlobStore();
            const writerLeases = new InMemoryToolsSandboxWriterLeaseStore();
            const tools = createArtifactTools({ blobStore });
            const writeArtifact = tools.find((t) => t.name === "write_artifact");
            const readArtifact = tools.find((t) => t.name === "read_artifact");
            const ctx = makeManagedContext({ mountRoot, subRoot, writerLeases });

            const flipper = startDirFlipper({
                flipPath: subRoot,
                outTarget: bobDir,
                stagingDir: path.join(staging, "real-sub"),
                stagingLink: path.join(staging, "link-sub"),
            });
            await flipper.ready;

            let fromOk = 0, fromRefused = 0, fromLeaks = 0, fromWrongBytes = 0;
            let toOk = 0, toRefused = 0;
            const N_FROM = 400;
            const N_TO = 300;
            try {
                for (let i = 0; i < N_FROM; i++) {
                    const name = `up-${i}.txt`;
                    const raw = await writeArtifact.handler({ fromFile: path.join(subRoot, "marker.txt"), filename: name }, ctx);
                    const ans = JSON.parse(raw);
                    if (ans.success === true) {
                        const uploaded = blobStore.stored.get(`sess-alice-1/${name}`);
                        assert.ok(uploaded, `expected uploaded artifact ${name}`);
                        const body = uploaded.toString("utf8");
                        if (body.includes(OTHER_MARKER)) fromLeaks++;
                        else if (body !== OWN_CONTENT) fromWrongBytes++;
                        else fromOk++;
                    } else {
                        assert.ok(typeof ans.error === "string" && ans.error.length > 0, `expected error code: ${raw}`);
                        fromRefused++;
                    }
                }
                for (let i = 0; i < N_TO; i++) {
                    const raw = await readArtifact.handler(
                        { sessionId: "sess-alice-1", filename: "seed.txt", toFile: path.join(subRoot, `down-${i % 8}.txt`) },
                        { ...ctx, toolCallId: `tc-to-${i}` },
                    );
                    const ans = JSON.parse(raw);
                    if (ans.success === true) toOk++;
                    else {
                        assert.ok(typeof ans.error === "string" && ans.error.length > 0, `expected error code: ${raw}`);
                        toRefused++;
                    }
                }
            } finally {
                const stats = await flipper.stop();
                const afterBob = snapshotTree(bobDir);
                const bobUnchanged = JSON.stringify(afterBob) === JSON.stringify(beforeBob);
                const writtenFiles = fs.readdirSync(subRoot).filter((n) => n.startsWith("down-") && n.endsWith(".txt"));
                console.log(
                    `[artifact-root-race] flips=${stats.flips} fromFile(N=${N_FROM}: ok=${fromOk}, refused=${fromRefused}, leaks=${fromLeaks}, wrongBytes=${fromWrongBytes}) `
                    + `toFile(N=${N_TO}: ok=${toOk}, refused=${toRefused}, writtenFiles=${writtenFiles.length}) bobUnchanged=${bobUnchanged}`,
                );
                assert.ok(stats.flips > 0, `expected flipper to execute > 0 flips, got ${stats.flips}`);
                assert.equal(fromLeaks, 0, `fromFile leaked other user's marker in ${fromLeaks} of ${N_FROM} calls`);
                assert.equal(fromWrongBytes, 0, `fromFile returned unexpected bytes in ${fromWrongBytes} calls`);
                assert.ok(fromOk > 0, `expected > 0 successful fromFile calls, got ${fromOk}`);
                assert.ok(fromRefused > 0, `expected > 0 refused fromFile calls, got ${fromRefused}`);
                assert.equal(fromOk + fromRefused, N_FROM);
                assert.ok(toOk > 0, `expected > 0 successful toFile calls, got ${toOk}`);
                assert.ok(toRefused > 0, `expected > 0 refused toFile calls, got ${toRefused}`);
                assert.equal(toOk + toRefused, N_TO);
                assert.ok(writtenFiles.length > 0, "expected at least one committed toFile in alice's folder");
                for (const wf of writtenFiles) {
                    assert.equal(fs.readFileSync(path.join(subRoot, wf), "utf8"), "artifact-tofile-payload\n", `exact bytes mismatch in ${wf}`);
                }
                assert.deepEqual(afterBob, beforeBob, "other user's folder must be byte-equal after toFile race");
            }
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });
});
