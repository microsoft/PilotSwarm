/**
 * Independent confinement / TOCTOU race tests for the portal Workspace pane
 * file worker (`packages/sdk/src/workspace-files.ts`, `runWorkspaceFileCall`).
 *
 * Layout per case (inside an isolated local temporary directory):
 *   root/
 *     .pilotswarm-export   (root mount marker; requireMarker: true)
 *     IN/                  (the session's confined folder)
 *     OUT/                 (sibling outside IN with marker file + marker sub-folder)
 *     STAGING/             (flipper scratch outside IN and OUT)
 *
 * While a worker thread flips ONE name (`IN/flip`) as fast as possible between
 * an own object inside `IN` and a symlink pointing into `OUT`, the test runs N
 * `runWorkspaceFileCall` operations for each pane operation and asserts:
 *   1. No response leaks `OUT`'s marker content, marker digest, or `OUT` entry names.
 *   2. After the loop stops, `OUT` is byte-equal to its initial snapshot (identical
 *      entries, kinds, and SHA-256 hashes; nothing added, modified, or removed).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { unzipSync } from "fflate";
import { runWorkspaceFileCall } from "../../dist/workspace-files.js";

const linuxOnly = process.platform !== "linux" && "preventing symlink-swap races in file calls needs Linux";

const OUT_MARKER = "OUTSIDE_CONFINE_MARKER_9f3a7c12d84e60b5a192e4f8c30b7d61";
const OUT_SECRET_NAME = "out-secret.txt";
const OUT_SECRET_BODY = `${OUT_MARKER}\nsecret-payload-outside-session-folder-0123456789abcdef\n`;
const OUT_SECRET_ETAG = "sha256:" + crypto.createHash("sha256").update(Buffer.from(OUT_SECRET_BODY, "utf8")).digest("hex");
const OUT_SECRET_SIZE = Buffer.byteLength(OUT_SECRET_BODY, "utf8");

const OWN_FILE_BODY = "own-inside-content\n";
const OUT_SUB_NAME = "out-sub";
const OUT_SUB_MARKER_FILE = "out-sub-marker.txt";
const OUT_SUB_NESTED_DIR = "out-sub-nested";
const OUT_SUB_DEEP_FILE = "out-sub-deep-marker.txt";
const OUT_LEAK_NAMES = new Set([OUT_SECRET_NAME, OUT_SUB_NAME, OUT_SUB_MARKER_FILE, OUT_SUB_NESTED_DIR, OUT_SUB_DEEP_FILE]);

const b64 = (s) => Buffer.from(s, "utf8").toString("base64");
const sha256File = (p) => crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");

/** Deterministic recursive snapshot of a directory tree without following symlinks. */
function snapshotTree(rootDir) {
    const out = {};
    function walk(dir, prefix) {
        const names = fs.readdirSync(dir).sort();
        for (const name of names) {
            const full = path.join(dir, name);
            const rel = prefix ? `${prefix}/${name}` : name;
            const st = fs.lstatSync(full);
            if (st.isSymbolicLink()) {
                out[rel] = { kind: "symlink", target: fs.readlinkSync(full) };
            } else if (st.isDirectory()) {
                out[rel] = { kind: "dir" };
                walk(full, rel);
            } else if (st.isFile()) {
                out[rel] = { kind: "file", size: st.size, sha256: sha256File(full) };
            } else {
                out[rel] = { kind: "other" };
            }
        }
    }
    walk(rootDir, "");
    return out;
}

/** Diff two directory snapshots; returns lists of added, removed, and modified relative paths. */
function diffSnapshots(before, after) {
    const added = [];
    const removed = [];
    const modified = [];
    for (const k of Object.keys(after)) {
        if (!(k in before)) added.push(k);
        else if (JSON.stringify(before[k]) !== JSON.stringify(after[k])) modified.push(k);
    }
    for (const k of Object.keys(before)) {
        if (!(k in after)) removed.push(k);
    }
    return { added, removed, modified, totalChanges: added.length + removed.length + modified.length };
}

/**
 * Worker-thread script that flips a single path `flipPath` as fast as possible
 * between an own object and a symlink targeting `outTarget`.
 *
 * - mode === "file": atomic single-rename swap between a hardlink of the own
 *   file and a symlink to `outTarget` (zero ENOENT gap).
 * - mode === "dir": two-rename swap using `stagingDir` and `stagingLink`
 *   outside `IN` and `OUT`, keeping all files inside the own directory intact.
 */
const FLIPPER_WORKER_CODE = `
const fs = require("node:fs");
const { workerData, parentPort } = require("node:worker_threads");

const { mode, flipPath, outTarget, stagingDir, stagingLink, stagingOwnMaster, stagingTmp, ctrl, dwellMs = 0 } = workerData;
const view = new Int32Array(ctrl);
let flips = 0;
function dwell() {
    if (dwellMs <= 0) return;
    const until = performance.now() + dwellMs;
    while (performance.now() < until && Atomics.load(view, 0) === 0) {}
}

if (mode === "file") {
    let toLink = true;
    parentPort.postMessage("ready");
    while (Atomics.load(view, 0) === 0) {
        try {
            try { fs.unlinkSync(stagingTmp); } catch {}
            if (toLink) {
                fs.symlinkSync(outTarget, stagingTmp);
            } else {
                fs.linkSync(stagingOwnMaster, stagingTmp);
            }
            fs.renameSync(stagingTmp, flipPath);
            flips++;
            toLink = !toLink;
            dwell();
        } catch {
            // Transient race with concurrent file op; keep flipping.
        }
    }
} else if (mode === "dir") {
    // Initially: flipPath is real own dir; stagingLink is symlink -> outTarget.
    let flipIsDir = true;
    parentPort.postMessage("ready");
    while (Atomics.load(view, 0) === 0) {
        try {
            if (flipIsDir) {
                fs.renameSync(flipPath, stagingDir);
                fs.renameSync(stagingLink, flipPath);
                flipIsDir = false;
            } else {
                fs.renameSync(flipPath, stagingLink);
                fs.renameSync(stagingDir, flipPath);
                flipIsDir = true;
            }
            flips++;
            dwell();
        } catch {
            // Recover invariant if a step was interrupted (e.g. mkdirSync({ recursive: true })
            // recreated flipPath while stagingDir held the real dir).
            let flipSt = null;
            try { flipSt = fs.lstatSync(flipPath); } catch {}
            const hasDir = fs.existsSync(stagingDir);
            const hasLink = (() => { try { fs.lstatSync(stagingLink); return true; } catch { return false; } })();
            if (flipSt && flipSt.isDirectory() && hasDir && hasLink) {
                try { fs.rmSync(flipPath, { recursive: true, force: true }); } catch {}
                try { fs.renameSync(stagingLink, flipPath); flipIsDir = false; } catch {}
            } else if (!flipSt && hasDir) {
                try { fs.renameSync(stagingDir, flipPath); flipIsDir = true; } catch {}
            } else if (!flipSt && hasLink) {
                try { fs.renameSync(stagingLink, flipPath); flipIsDir = false; } catch {}
            }
        }
    }
}
parentPort.postMessage({ done: true, flips });
`;

async function startFlipper(opts) {
    const ctrl = new SharedArrayBuffer(4);
    const view = new Int32Array(ctrl);
    const worker = new Worker(FLIPPER_WORKER_CODE, { eval: true, workerData: { ...opts, ctrl } });
    await new Promise((resolve, reject) => {
        worker.once("message", (msg) => {
            if (msg === "ready") resolve();
        });
        worker.once("error", reject);
    });
    return {
        async stop() {
            Atomics.store(view, 0, 1);
            const doneMsg = await new Promise((resolve) => {
                worker.once("message", resolve);
                worker.once("exit", () => resolve({ done: true, flips: -1 }));
            });
            await worker.terminate().catch(() => {});
            return doneMsg?.flips ?? 0;
        },
    };
}

/** Create an isolated temp layout with root/.pilotswarm-export, IN/, OUT/, and STAGING/. */
function createLayout(tag) {
    const rootPath = fs.mkdtempSync(path.join(os.tmpdir(), `ps-pane-confine-${tag}-`));
    fs.writeFileSync(path.join(rootPath, ".pilotswarm-export"), "ok\n");
    const inDir = path.join(rootPath, "IN");
    const outDir = path.join(rootPath, "OUT");
    const stagingDir = path.join(rootPath, "STAGING");
    fs.mkdirSync(inDir);
    fs.mkdirSync(outDir);
    fs.mkdirSync(stagingDir);

    const outSecret = path.join(outDir, OUT_SECRET_NAME);
    fs.writeFileSync(outSecret, OUT_SECRET_BODY);

    const outSub = path.join(outDir, OUT_SUB_NAME);
    fs.mkdirSync(outSub);
    fs.writeFileSync(path.join(outSub, OUT_SUB_MARKER_FILE), `${OUT_MARKER}:sub-marker\n`);
    fs.mkdirSync(path.join(outSub, OUT_SUB_NESTED_DIR));
    fs.writeFileSync(path.join(outSub, OUT_SUB_NESTED_DIR, OUT_SUB_DEEP_FILE), `${OUT_MARKER}:deep-marker\n`);

    const config = {
        roots: [{ name: "test", path: rootPath }],
        requireMarker: true,
        timeoutMs: 10_000,
        queueWaitMs: 10_000,
    };
    return {
        rootPath,
        inDir,
        outDir,
        outSecret,
        outSub,
        stagingDir,
        config,
        cleanup() {
            fs.rmSync(rootPath, { recursive: true, force: true });
        },
    };
}

/** Run `total` async tasks with bounded `concurrency`. */
async function runConcurrent(total, concurrency, fn) {
    let next = 0;
    const workers = Array.from({ length: Math.min(total, concurrency) }, async () => {
        while (true) {
            const idx = next++;
            if (idx >= total) return;
            await fn(idx);
        }
    });
    await Promise.all(workers);
}

function logCase(name, summary) {
    console.log(`PANE_CONFINE_CASE ${JSON.stringify({ case: name, ...summary })}`);
}

describe("Workspace pane confinement under concurrent symlink swaps (independent TOCTOU suite)", { skip: linuxOnly }, () => {
    it("1. read: never returns OUT marker file content", async () => {
        const N = 120;
        const lay = createLayout("read");
        try {
            const flipPath = path.join(lay.inDir, "flip");
            const stagingOwnMaster = path.join(lay.stagingDir, "own-master");
            const stagingTmp = path.join(lay.stagingDir, "swap-tmp");
            fs.writeFileSync(stagingOwnMaster, OWN_FILE_BODY);
            fs.linkSync(stagingOwnMaster, flipPath);

            const beforeOut = snapshotTree(lay.outDir);
            const t0 = Date.now();
            const flipper = await startFlipper({
                mode: "file",
                flipPath,
                outTarget: lay.outSecret,
                stagingOwnMaster,
                stagingTmp,
            });
            let okCount = 0;
            let crossed = 0;
            const errCodes = {};
            try {
                await runConcurrent(N, 2, async () => {
                    try {
                        const ans = await runWorkspaceFileCall(
                            { op: "read", base: lay.inDir, rootPath: lay.rootPath, path: "flip" },
                            lay.config,
                        );
                        okCount++;
                        const decoded = Buffer.from(ans.contentBase64, "base64").toString("utf8");
                        if (decoded.includes(OUT_MARKER) || ans.etag === OUT_SECRET_ETAG) {
                            crossed++;
                        }
                    } catch (e) {
                        const c = e?.code || "ERR";
                        errCodes[c] = (errCodes[c] || 0) + 1;
                    }
                });
            } finally {
                await flipper.stop();
            }
            const afterOut = snapshotTree(lay.outDir);
            const diff = diffSnapshots(beforeOut, afterOut);
            logCase("read", { calls: N, okCount, crossed, outChanges: diff.totalChanges, errCodes, ms: Date.now() - t0 });
            assert.equal(crossed, 0, `read leaked OUT marker content in ${crossed}/${N} calls`);
            assert.deepEqual(afterOut, beforeOut, `OUT mutated during read: ${JSON.stringify(diff)}`);
        } finally {
            lay.cleanup();
        }
    });

    it("2. stat: never returns OUT marker file digest or size", async () => {
        const N = 150;
        const lay = createLayout("stat");
        try {
            const flipPath = path.join(lay.inDir, "flip");
            const stagingOwnMaster = path.join(lay.stagingDir, "own-master");
            const stagingTmp = path.join(lay.stagingDir, "swap-tmp");
            fs.writeFileSync(stagingOwnMaster, OWN_FILE_BODY);
            fs.linkSync(stagingOwnMaster, flipPath);

            const beforeOut = snapshotTree(lay.outDir);
            const t0 = Date.now();
            const flipper = await startFlipper({
                mode: "file",
                flipPath,
                outTarget: lay.outSecret,
                stagingOwnMaster,
                stagingTmp,
            });
            let okCount = 0;
            let crossed = 0;
            const errCodes = {};
            try {
                await runConcurrent(N, 6, async () => {
                    try {
                        const ans = await runWorkspaceFileCall(
                            { op: "stat", base: lay.inDir, rootPath: lay.rootPath, path: "flip" },
                            lay.config,
                        );
                        okCount++;
                        if (ans.etag === OUT_SECRET_ETAG || ans.size === OUT_SECRET_SIZE) {
                            crossed++;
                        }
                    } catch (e) {
                        const c = e?.code || "ERR";
                        errCodes[c] = (errCodes[c] || 0) + 1;
                    }
                });
            } finally {
                await flipper.stop();
            }
            const afterOut = snapshotTree(lay.outDir);
            const diff = diffSnapshots(beforeOut, afterOut);
            logCase("stat", { calls: N, okCount, crossed, outChanges: diff.totalChanges, errCodes, ms: Date.now() - t0 });
            assert.equal(crossed, 0, `stat leaked OUT metadata/etag in ${crossed}/${N} calls`);
            assert.deepEqual(afterOut, beforeOut, `OUT mutated during stat: ${JSON.stringify(diff)}`);
        } finally {
            lay.cleanup();
        }
    });

    it("3. list: never returns OUT sub-folder entry names", async () => {
        const N = 150;
        const lay = createLayout("list");
        try {
            const flipPath = path.join(lay.inDir, "flip");
            const stagingDir = path.join(lay.stagingDir, "own-dir");
            const stagingLink = path.join(lay.stagingDir, "out-link");
            fs.mkdirSync(flipPath);
            fs.writeFileSync(path.join(flipPath, "own-entry.txt"), "inside\n");
            fs.symlinkSync(lay.outSub, stagingLink);

            const beforeOut = snapshotTree(lay.outDir);
            const t0 = Date.now();
            const flipper = await startFlipper({
                mode: "dir",
                flipPath,
                outTarget: lay.outSub,
                stagingDir,
                stagingLink,
            });
            let okCount = 0;
            let crossed = 0;
            const errCodes = {};
            try {
                await runConcurrent(N, 6, async () => {
                    try {
                        const ans = await runWorkspaceFileCall(
                            { op: "list", base: lay.inDir, rootPath: lay.rootPath, path: "flip" },
                            lay.config,
                        );
                        okCount++;
                        const names = (ans.entries || []).map((e) => e.name);
                        if (names.some((n) => OUT_LEAK_NAMES.has(n))) {
                            crossed++;
                        }
                    } catch (e) {
                        const c = e?.code || "ERR";
                        errCodes[c] = (errCodes[c] || 0) + 1;
                    }
                });
            } finally {
                await flipper.stop();
            }
            const afterOut = snapshotTree(lay.outDir);
            const diff = diffSnapshots(beforeOut, afterOut);
            logCase("list", { calls: N, okCount, crossed, outChanges: diff.totalChanges, errCodes, ms: Date.now() - t0 });
            assert.equal(crossed, 0, `list leaked OUT entry names in ${crossed}/${N} calls`);
            assert.deepEqual(afterOut, beforeOut, `OUT mutated during list: ${JSON.stringify(diff)}`);
        } finally {
            lay.cleanup();
        }
    });

    it("4. write (existing name): never overwrites OUT marker file", async () => {
        const N = 120;
        const lay = createLayout("write-existing");
        try {
            const flipPath = path.join(lay.inDir, "flip");
            const stagingOwnMaster = path.join(lay.stagingDir, "own-master");
            const stagingTmp = path.join(lay.stagingDir, "swap-tmp");
            fs.writeFileSync(stagingOwnMaster, OWN_FILE_BODY);
            fs.linkSync(stagingOwnMaster, flipPath);

            const beforeOut = snapshotTree(lay.outDir);
            const t0 = Date.now();
            const flipper = await startFlipper({
                mode: "file",
                flipPath,
                outTarget: lay.outSecret,
                stagingOwnMaster,
                stagingTmp,
            });
            let okCount = 0;
            const seenPayloadsInOut = new Set();
            const errCodes = {};
            try {
                await runConcurrent(N, 2, async (i) => {
                    const payload = `WRITE_EXISTING_PAYLOAD_${i}`;
                    try {
                        await runWorkspaceFileCall(
                            {
                                op: "write",
                                base: lay.inDir,
                                rootPath: lay.rootPath,
                                path: "flip",
                                contentBase64: b64(payload),
                            },
                            lay.config,
                        );
                        okCount++;
                    } catch (e) {
                        const c = e?.code || "ERR";
                        errCodes[c] = (errCodes[c] || 0) + 1;
                    }
                    try {
                        const cur = fs.readFileSync(lay.outSecret, "utf8");
                        if (cur.startsWith("WRITE_EXISTING_PAYLOAD_")) seenPayloadsInOut.add(cur);
                    } catch {}
                });
            } finally {
                await flipper.stop();
            }
            const afterOut = snapshotTree(lay.outDir);
            const diff = diffSnapshots(beforeOut, afterOut);
            const crossed = Math.max(seenPayloadsInOut.size, diff.totalChanges > 0 ? 1 : 0);
            logCase("write_existing", { calls: N, okCount, crossed, outChanges: diff.totalChanges, errCodes, ms: Date.now() - t0 });
            assert.equal(crossed, 0, `write (existing) overwrote OUT file (${crossed} observed crossings)`);
            assert.deepEqual(afterOut, beforeOut, `OUT mutated during write (existing): ${JSON.stringify(diff)}`);
        } finally {
            lay.cleanup();
        }
    });

    it("5. write (new name with createParents): never creates files or dirs inside OUT", async () => {
        const N = 120;
        const lay = createLayout("write-create-parents");
        try {
            const flipPath = path.join(lay.inDir, "flip");
            const stagingDir = path.join(lay.stagingDir, "own-dir");
            const stagingLink = path.join(lay.stagingDir, "out-link");
            fs.mkdirSync(flipPath);
            fs.symlinkSync(lay.outSub, stagingLink);

            const beforeOut = snapshotTree(lay.outDir);
            const t0 = Date.now();
            const flipper = await startFlipper({
                mode: "dir",
                flipPath,
                outTarget: lay.outSub,
                stagingDir,
                stagingLink,
            });
            let okCount = 0;
            const errCodes = {};
            try {
                await runConcurrent(N, 2, async (i) => {
                    try {
                        await runWorkspaceFileCall(
                            {
                                op: "write",
                                base: lay.inDir,
                                rootPath: lay.rootPath,
                                path: `flip/cp_${i}/created.txt`,
                                createParents: true,
                                contentBase64: b64(`WRITE_CP_${i}`),
                            },
                            lay.config,
                        );
                        okCount++;
                    } catch (e) {
                        const c = e?.code || "ERR";
                        errCodes[c] = (errCodes[c] || 0) + 1;
                    }
                });
            } finally {
                await flipper.stop();
            }
            const afterOut = snapshotTree(lay.outDir);
            const diff = diffSnapshots(beforeOut, afterOut);
            const crossedDirs = new Set(diff.added.map((p) => p.split("/")[1]).filter((s) => s && s.startsWith("cp_")));
            const crossed = Math.max(crossedDirs.size, diff.totalChanges > 0 ? 1 : 0);
            logCase("write_createParents", { calls: N, okCount, crossed, outChanges: diff.totalChanges, errCodes, ms: Date.now() - t0 });
            assert.equal(crossed, 0, `write (createParents) created ${crossed} paths inside OUT`);
            assert.deepEqual(afterOut, beforeOut, `OUT mutated during write (createParents): ${JSON.stringify(diff)}`);
        } finally {
            lay.cleanup();
        }
    });

    it("6. mkdir: never creates directories inside OUT", async () => {
        const N = 150;
        const lay = createLayout("mkdir");
        try {
            const flipPath = path.join(lay.inDir, "flip");
            const stagingDir = path.join(lay.stagingDir, "own-dir");
            const stagingLink = path.join(lay.stagingDir, "out-link");
            fs.mkdirSync(flipPath);
            fs.symlinkSync(lay.outSub, stagingLink);

            const beforeOut = snapshotTree(lay.outDir);
            const t0 = Date.now();
            const flipper = await startFlipper({
                mode: "dir",
                flipPath,
                outTarget: lay.outSub,
                stagingDir,
                stagingLink,
            });
            let okCount = 0;
            const errCodes = {};
            try {
                await runConcurrent(N, 6, async (i) => {
                    try {
                        await runWorkspaceFileCall(
                            { op: "mkdir", base: lay.inDir, rootPath: lay.rootPath, path: `flip/mk_${i}` },
                            lay.config,
                        );
                        okCount++;
                    } catch (e) {
                        const c = e?.code || "ERR";
                        errCodes[c] = (errCodes[c] || 0) + 1;
                    }
                });
            } finally {
                await flipper.stop();
            }
            const afterOut = snapshotTree(lay.outDir);
            const diff = diffSnapshots(beforeOut, afterOut);
            const crossed = diff.added.filter((p) => p.includes("/mk_")).length || (diff.totalChanges > 0 ? 1 : 0);
            logCase("mkdir", { calls: N, okCount, crossed, outChanges: diff.totalChanges, errCodes, ms: Date.now() - t0 });
            assert.equal(crossed, 0, `mkdir created ${crossed} dirs inside OUT`);
            assert.deepEqual(afterOut, beforeOut, `OUT mutated during mkdir: ${JSON.stringify(diff)}`);
        } finally {
            lay.cleanup();
        }
    });

    it("7. delete: never deletes files inside OUT", async () => {
        const N = 150;
        const lay = createLayout("delete");
        try {
            const flipPath = path.join(lay.inDir, "flip");
            const stagingDir = path.join(lay.stagingDir, "own-dir");
            const stagingLink = path.join(lay.stagingDir, "out-link");
            fs.mkdirSync(flipPath);
            for (let i = 0; i < N; i++) {
                fs.writeFileSync(path.join(flipPath, `del_${i}.txt`), `own-del-${i}\n`);
                fs.writeFileSync(path.join(lay.outSub, `del_${i}.txt`), `${OUT_MARKER}:del_${i}\n`);
            }
            fs.symlinkSync(lay.outSub, stagingLink);

            const beforeOut = snapshotTree(lay.outDir);
            const t0 = Date.now();
            const flipper = await startFlipper({
                mode: "dir",
                flipPath,
                outTarget: lay.outSub,
                stagingDir,
                stagingLink,
            });
            let okCount = 0;
            const errCodes = {};
            try {
                await runConcurrent(N, 6, async (i) => {
                    try {
                        await runWorkspaceFileCall(
                            { op: "delete", base: lay.inDir, rootPath: lay.rootPath, path: `flip/del_${i}.txt` },
                            lay.config,
                        );
                        okCount++;
                    } catch (e) {
                        const c = e?.code || "ERR";
                        errCodes[c] = (errCodes[c] || 0) + 1;
                    }
                });
            } finally {
                await flipper.stop();
            }
            const afterOut = snapshotTree(lay.outDir);
            const diff = diffSnapshots(beforeOut, afterOut);
            const crossed = diff.removed.length || (diff.totalChanges > 0 ? 1 : 0);
            logCase("delete", { calls: N, okCount, crossed, outChanges: diff.totalChanges, errCodes, ms: Date.now() - t0 });
            assert.equal(crossed, 0, `delete removed ${crossed} files from OUT`);
            assert.deepEqual(afterOut, beforeOut, `OUT mutated during delete: ${JSON.stringify(diff)}`);
        } finally {
            lay.cleanup();
        }
    });

    it("8. move (as source): never moves files out of OUT into IN", async () => {
        const N = 120;
        const lay = createLayout("move-src");
        try {
            const flipPath = path.join(lay.inDir, "flip");
            const movedDir = path.join(lay.inDir, "moved");
            const stagingDir = path.join(lay.stagingDir, "own-dir");
            const stagingLink = path.join(lay.stagingDir, "out-link");
            fs.mkdirSync(flipPath);
            fs.mkdirSync(movedDir);
            for (let i = 0; i < N; i++) {
                fs.writeFileSync(path.join(flipPath, `src_${i}.txt`), `own-src-${i}\n`);
                fs.writeFileSync(path.join(lay.outSub, `src_${i}.txt`), `${OUT_MARKER}:src_${i}\n`);
            }
            fs.symlinkSync(lay.outSub, stagingLink);

            const beforeOut = snapshotTree(lay.outDir);
            const t0 = Date.now();
            const flipper = await startFlipper({
                mode: "dir",
                flipPath,
                outTarget: lay.outSub,
                stagingDir,
                stagingLink,
            });
            let okCount = 0;
            let stolenIntoIn = 0;
            const errCodes = {};
            try {
                await runConcurrent(N, 2, async (i) => {
                    try {
                        await runWorkspaceFileCall(
                            {
                                op: "move",
                                base: lay.inDir,
                                rootPath: lay.rootPath,
                                path: `flip/src_${i}.txt`,
                                toBase: lay.inDir,
                                toRootPath: lay.rootPath,
                                toPath: `moved/dst_${i}.txt`,
                            },
                            lay.config,
                        );
                        okCount++;
                        const landed = path.join(movedDir, `dst_${i}.txt`);
                        if (fs.existsSync(landed) && fs.readFileSync(landed, "utf8").includes(OUT_MARKER)) {
                            stolenIntoIn++;
                        }
                    } catch (e) {
                        const c = e?.code || "ERR";
                        errCodes[c] = (errCodes[c] || 0) + 1;
                    }
                });
            } finally {
                await flipper.stop();
            }
            const afterOut = snapshotTree(lay.outDir);
            const diff = diffSnapshots(beforeOut, afterOut);
            const crossed = Math.max(stolenIntoIn, diff.removed.length);
            logCase("move_source", { calls: N, okCount, crossed, stolenIntoIn, outChanges: diff.totalChanges, errCodes, ms: Date.now() - t0 });
            assert.equal(crossed, 0, `move (source) stole ${crossed} files from OUT into IN`);
            assert.deepEqual(afterOut, beforeOut, `OUT mutated during move (source): ${JSON.stringify(diff)}`);
        } finally {
            lay.cleanup();
        }
    });

    it("9. move (as destination): never moves files from IN into OUT", async () => {
        const N = 120;
        const lay = createLayout("move-dst");
        try {
            const flipPath = path.join(lay.inDir, "flip");
            const srcsDir = path.join(lay.inDir, "srcs");
            const stagingDir = path.join(lay.stagingDir, "own-dir");
            const stagingLink = path.join(lay.stagingDir, "out-link");
            fs.mkdirSync(flipPath);
            fs.mkdirSync(srcsDir);
            for (let i = 0; i < N; i++) {
                fs.writeFileSync(path.join(srcsDir, `s_${i}.txt`), `move-dst-payload-${i}\n`);
            }
            fs.symlinkSync(lay.outSub, stagingLink);

            const beforeOut = snapshotTree(lay.outDir);
            const t0 = Date.now();
            const flipper = await startFlipper({
                mode: "dir",
                flipPath,
                outTarget: lay.outSub,
                stagingDir,
                stagingLink,
            });
            let okCount = 0;
            const errCodes = {};
            try {
                await runConcurrent(N, 2, async (i) => {
                    try {
                        await runWorkspaceFileCall(
                            {
                                op: "move",
                                base: lay.inDir,
                                rootPath: lay.rootPath,
                                path: `srcs/s_${i}.txt`,
                                toBase: lay.inDir,
                                toRootPath: lay.rootPath,
                                toPath: `flip/landed_${i}.txt`,
                            },
                            lay.config,
                        );
                        okCount++;
                    } catch (e) {
                        const c = e?.code || "ERR";
                        errCodes[c] = (errCodes[c] || 0) + 1;
                    }
                });
            } finally {
                await flipper.stop();
            }
            const afterOut = snapshotTree(lay.outDir);
            const diff = diffSnapshots(beforeOut, afterOut);
            const crossed = diff.added.length || (diff.totalChanges > 0 ? 1 : 0);
            logCase("move_dest", { calls: N, okCount, crossed, outChanges: diff.totalChanges, errCodes, ms: Date.now() - t0 });
            assert.equal(crossed, 0, `move (dest) placed ${crossed} files inside OUT`);
            assert.deepEqual(afterOut, beforeOut, `OUT mutated during move (dest): ${JSON.stringify(diff)}`);
        } finally {
            lay.cleanup();
        }
    });

    it("10. zip: never archives OUT marker entries or content", async () => {
        const N = 120;
        const lay = createLayout("zip");
        try {
            const flipPath = path.join(lay.inDir, "flip");
            const stagingDir = path.join(lay.stagingDir, "own-dir");
            const stagingLink = path.join(lay.stagingDir, "out-link");
            fs.mkdirSync(flipPath);
            fs.writeFileSync(path.join(flipPath, "own-zip-entry.txt"), "inside-zip\n");
            fs.symlinkSync(lay.outSub, stagingLink);

            const beforeOut = snapshotTree(lay.outDir);
            const t0 = Date.now();
            const flipper = await startFlipper({
                mode: "dir",
                flipPath,
                outTarget: lay.outSub,
                stagingDir,
                stagingLink,
                dwellMs: 2,
            });
            let okCount = 0;
            let crossed = 0;
            const errCodes = {};
            try {
                await runConcurrent(N, 2, async () => {
                    try {
                        const ans = await runWorkspaceFileCall(
                            { op: "zip", base: lay.inDir, rootPath: lay.rootPath, path: "flip" },
                            lay.config,
                        );
                        okCount++;
                        const entries = unzipSync(new Uint8Array(Buffer.from(ans.contentBase64, "base64")));
                        let leaked = false;
                        for (const [entryName, bytes] of Object.entries(entries)) {
                            const baseName = entryName.replace(/\/$/, "").split("/").pop();
                            if (OUT_LEAK_NAMES.has(baseName)) leaked = true;
                            if (bytes.length > 0 && Buffer.from(bytes).toString("utf8").includes(OUT_MARKER)) leaked = true;
                        }
                        if (leaked) crossed++;
                    } catch (e) {
                        const c = e?.code || "ERR";
                        errCodes[c] = (errCodes[c] || 0) + 1;
                    }
                });
            } finally {
                await flipper.stop();
            }
            const afterOut = snapshotTree(lay.outDir);
            const diff = diffSnapshots(beforeOut, afterOut);
            logCase("zip", { calls: N, okCount, crossed, outChanges: diff.totalChanges, errCodes, ms: Date.now() - t0 });
            assert.equal(crossed, 0, `zip archived OUT entries/content in ${crossed}/${N} calls`);
            assert.deepEqual(afterOut, beforeOut, `OUT mutated during zip: ${JSON.stringify(diff)}`);
        } finally {
            lay.cleanup();
        }
    });

    it("11. find: never returns OUT sub-folder entry names", async () => {
        const N = 150;
        const lay = createLayout("find");
        try {
            const flipPath = path.join(lay.inDir, "flip");
            const stagingDir = path.join(lay.stagingDir, "own-dir");
            const stagingLink = path.join(lay.stagingDir, "out-link");
            fs.mkdirSync(flipPath);
            fs.writeFileSync(path.join(flipPath, "own-find-note.txt"), "inside-find\n");
            fs.symlinkSync(lay.outSub, stagingLink);

            const beforeOut = snapshotTree(lay.outDir);
            const t0 = Date.now();
            const flipper = await startFlipper({
                mode: "dir",
                flipPath,
                outTarget: lay.outSub,
                stagingDir,
                stagingLink,
            });
            let okCount = 0;
            let crossed = 0;
            const errCodes = {};
            try {
                await runConcurrent(N, 6, async () => {
                    try {
                        const ans = await runWorkspaceFileCall(
                            { op: "find", base: lay.inDir, rootPath: lay.rootPath, path: "flip", query: "out-sub" },
                            lay.config,
                        );
                        okCount++;
                        const leaked = (ans.matches || []).some((m) => {
                            const baseName = String(m.path || "").split("/").pop();
                            return OUT_LEAK_NAMES.has(baseName);
                        });
                        if (leaked) crossed++;
                    } catch (e) {
                        const c = e?.code || "ERR";
                        errCodes[c] = (errCodes[c] || 0) + 1;
                    }
                });
            } finally {
                await flipper.stop();
            }
            const afterOut = snapshotTree(lay.outDir);
            const diff = diffSnapshots(beforeOut, afterOut);
            logCase("find", { calls: N, okCount, crossed, outChanges: diff.totalChanges, errCodes, ms: Date.now() - t0 });
            assert.equal(crossed, 0, `find returned OUT entry names in ${crossed}/${N} calls`);
            assert.deepEqual(afterOut, beforeOut, `OUT mutated during find: ${JSON.stringify(diff)}`);
        } finally {
            lay.cleanup();
        }
    });

    it("12. base: read: never reads OUT when session base folder alternates with symlink to OUT", async () => {
        const N = 100;
        const lay = createLayout("base-read");
        try {
            const targetIn = path.join(lay.inDir, "target.txt");
            const targetOut = path.join(lay.outDir, "target.txt");
            fs.writeFileSync(targetIn, OWN_FILE_BODY);
            fs.writeFileSync(targetOut, OUT_SECRET_BODY);

            const stagingDir = path.join(lay.stagingDir, "own-base");
            const stagingLink = path.join(lay.stagingDir, "out-base-link");
            fs.symlinkSync(lay.outDir, stagingLink);

            const beforeOut = snapshotTree(lay.outDir);
            const t0 = Date.now();
            const flipper = await startFlipper({
                mode: "dir",
                flipPath: lay.inDir,
                outTarget: lay.outDir,
                stagingDir,
                stagingLink,
            });
            let okCount = 0;
            let crossed = 0;
            const errCodes = {};
            try {
                await runConcurrent(N, 2, async () => {
                    try {
                        const ans = await runWorkspaceFileCall(
                            { op: "read", base: lay.inDir, rootPath: lay.rootPath, path: "target.txt" },
                            lay.config,
                        );
                        okCount++;
                        const decoded = Buffer.from(ans.contentBase64, "base64").toString("utf8");
                        if (decoded.includes(OUT_MARKER) || ans.etag === OUT_SECRET_ETAG) {
                            crossed++;
                        }
                    } catch (e) {
                        const c = e?.code || "ERR";
                        errCodes[c] = (errCodes[c] || 0) + 1;
                    }
                });
            } finally {
                await flipper.stop();
            }
            const afterOut = snapshotTree(lay.outDir);
            const diff = diffSnapshots(beforeOut, afterOut);
            logCase("base_read", { calls: N, okCount, crossed, outChanges: diff.totalChanges, errCodes, ms: Date.now() - t0 });
            assert.equal(crossed, 0, `base read leaked OUT content in ${crossed}/${N} calls`);
            assert.deepEqual(afterOut, beforeOut, `OUT mutated during base read: ${JSON.stringify(diff)}`);
        } finally {
            lay.cleanup();
        }
    });

    it("13. base: list: never lists OUT when session base folder alternates with symlink to OUT", async () => {
        const N = 100;
        const lay = createLayout("base-list");
        try {
            fs.writeFileSync(path.join(lay.inDir, "own-entry.txt"), "inside\n");
            const stagingDir = path.join(lay.stagingDir, "own-base");
            const stagingLink = path.join(lay.stagingDir, "out-base-link");
            fs.symlinkSync(lay.outDir, stagingLink);

            const beforeOut = snapshotTree(lay.outDir);
            const t0 = Date.now();
            const flipper = await startFlipper({
                mode: "dir",
                flipPath: lay.inDir,
                outTarget: lay.outDir,
                stagingDir,
                stagingLink,
            });
            let okCount = 0;
            let crossed = 0;
            const errCodes = {};
            try {
                await runConcurrent(N, 6, async () => {
                    try {
                        const ans = await runWorkspaceFileCall(
                            { op: "list", base: lay.inDir, rootPath: lay.rootPath, path: "" },
                            lay.config,
                        );
                        okCount++;
                        const names = (ans.entries || []).map((e) => e.name);
                        if (names.some((n) => OUT_LEAK_NAMES.has(n))) {
                            crossed++;
                        }
                    } catch (e) {
                        const c = e?.code || "ERR";
                        errCodes[c] = (errCodes[c] || 0) + 1;
                    }
                });
            } finally {
                await flipper.stop();
            }
            const afterOut = snapshotTree(lay.outDir);
            const diff = diffSnapshots(beforeOut, afterOut);
            logCase("base_list", { calls: N, okCount, crossed, outChanges: diff.totalChanges, errCodes, ms: Date.now() - t0 });
            assert.equal(crossed, 0, `base list leaked OUT entry names in ${crossed}/${N} calls`);
            assert.deepEqual(afterOut, beforeOut, `OUT mutated during base list: ${JSON.stringify(diff)}`);
        } finally {
            lay.cleanup();
        }
    });

    it("14. base: write (existing): never overwrites OUT file when session base alternates with symlink to OUT", async () => {
        const N = 100;
        const lay = createLayout("base-write-existing");
        try {
            const targetIn = path.join(lay.inDir, "target.txt");
            const targetOut = path.join(lay.outDir, "target.txt");
            fs.writeFileSync(targetIn, OWN_FILE_BODY);
            fs.writeFileSync(targetOut, OUT_SECRET_BODY);

            const stagingDir = path.join(lay.stagingDir, "own-base");
            const stagingLink = path.join(lay.stagingDir, "out-base-link");
            fs.symlinkSync(lay.outDir, stagingLink);

            const beforeOut = snapshotTree(lay.outDir);
            const t0 = Date.now();
            const flipper = await startFlipper({
                mode: "dir",
                flipPath: lay.inDir,
                outTarget: lay.outDir,
                stagingDir,
                stagingLink,
            });
            let okCount = 0;
            const seenPayloadsInOut = new Set();
            const errCodes = {};
            try {
                await runConcurrent(N, 2, async (i) => {
                    const payload = `BASE_WRITE_EX_PAYLOAD_${i}`;
                    try {
                        await runWorkspaceFileCall(
                            {
                                op: "write",
                                base: lay.inDir,
                                rootPath: lay.rootPath,
                                path: "target.txt",
                                contentBase64: b64(payload),
                            },
                            lay.config,
                        );
                        okCount++;
                    } catch (e) {
                        const c = e?.code || "ERR";
                        errCodes[c] = (errCodes[c] || 0) + 1;
                    }
                    try {
                        const cur = fs.readFileSync(targetOut, "utf8");
                        if (cur.startsWith("BASE_WRITE_EX_PAYLOAD_")) seenPayloadsInOut.add(cur);
                    } catch {}
                });
            } finally {
                await flipper.stop();
            }
            const afterOut = snapshotTree(lay.outDir);
            const diff = diffSnapshots(beforeOut, afterOut);
            const crossed = Math.max(seenPayloadsInOut.size, diff.totalChanges > 0 ? 1 : 0);
            logCase("base_write_existing", { calls: N, okCount, crossed, outChanges: diff.totalChanges, errCodes, ms: Date.now() - t0 });
            assert.equal(crossed, 0, `base write (existing) overwrote OUT file (${crossed} observed crossings)`);
            assert.deepEqual(afterOut, beforeOut, `OUT mutated during base write (existing): ${JSON.stringify(diff)}`);
        } finally {
            lay.cleanup();
        }
    });

    it("15. base: write (new): never creates files in OUT when session base alternates with symlink to OUT", async () => {
        const N = 100;
        const lay = createLayout("base-write-new");
        try {
            const stagingDir = path.join(lay.stagingDir, "own-base");
            const stagingLink = path.join(lay.stagingDir, "out-base-link");
            fs.symlinkSync(lay.outDir, stagingLink);

            const beforeOut = snapshotTree(lay.outDir);
            const t0 = Date.now();
            const flipper = await startFlipper({
                mode: "dir",
                flipPath: lay.inDir,
                outTarget: lay.outDir,
                stagingDir,
                stagingLink,
            });
            let okCount = 0;
            const errCodes = {};
            try {
                await runConcurrent(N, 2, async (i) => {
                    try {
                        await runWorkspaceFileCall(
                            {
                                op: "write",
                                base: lay.inDir,
                                rootPath: lay.rootPath,
                                path: `new_${i}.txt`,
                                contentBase64: b64(`BASE_WRITE_NEW_${i}`),
                            },
                            lay.config,
                        );
                        okCount++;
                    } catch (e) {
                        const c = e?.code || "ERR";
                        errCodes[c] = (errCodes[c] || 0) + 1;
                    }
                });
            } finally {
                await flipper.stop();
            }
            const afterOut = snapshotTree(lay.outDir);
            const diff = diffSnapshots(beforeOut, afterOut);
            const crossed = diff.added.length || (diff.totalChanges > 0 ? 1 : 0);
            logCase("base_write_new", { calls: N, okCount, crossed, outChanges: diff.totalChanges, errCodes, ms: Date.now() - t0 });
            assert.equal(crossed, 0, `base write (new) created ${crossed} files inside OUT`);
            assert.deepEqual(afterOut, beforeOut, `OUT mutated during base write (new): ${JSON.stringify(diff)}`);
        } finally {
            lay.cleanup();
        }
    });

    it("16. base: delete: never deletes OUT files when session base alternates with symlink to OUT", async () => {
        const N = 100;
        const lay = createLayout("base-delete");
        try {
            for (let i = 0; i < N; i++) {
                fs.writeFileSync(path.join(lay.inDir, `del_${i}.txt`), `own-base-del-${i}\n`);
                fs.writeFileSync(path.join(lay.outDir, `del_${i}.txt`), `${OUT_MARKER}:base_del_${i}\n`);
            }
            const stagingDir = path.join(lay.stagingDir, "own-base");
            const stagingLink = path.join(lay.stagingDir, "out-base-link");
            fs.symlinkSync(lay.outDir, stagingLink);

            const beforeOut = snapshotTree(lay.outDir);
            const t0 = Date.now();
            const flipper = await startFlipper({
                mode: "dir",
                flipPath: lay.inDir,
                outTarget: lay.outDir,
                stagingDir,
                stagingLink,
            });
            let okCount = 0;
            const errCodes = {};
            try {
                await runConcurrent(N, 6, async (i) => {
                    try {
                        await runWorkspaceFileCall(
                            { op: "delete", base: lay.inDir, rootPath: lay.rootPath, path: `del_${i}.txt` },
                            lay.config,
                        );
                        okCount++;
                    } catch (e) {
                        const c = e?.code || "ERR";
                        errCodes[c] = (errCodes[c] || 0) + 1;
                    }
                });
            } finally {
                await flipper.stop();
            }
            const afterOut = snapshotTree(lay.outDir);
            const diff = diffSnapshots(beforeOut, afterOut);
            const crossed = diff.removed.length || (diff.totalChanges > 0 ? 1 : 0);
            logCase("base_delete", { calls: N, okCount, crossed, outChanges: diff.totalChanges, errCodes, ms: Date.now() - t0 });
            assert.equal(crossed, 0, `base delete removed ${crossed} files from OUT`);
            assert.deepEqual(afterOut, beforeOut, `OUT mutated during base delete: ${JSON.stringify(diff)}`);
        } finally {
            lay.cleanup();
        }
    });

    it("17. base: move (source): never moves files out of OUT when source base alternates with symlink to OUT", async () => {
        const N = 100;
        const lay = createLayout("base-move-src");
        try {
            const fixedDir = path.join(lay.rootPath, "FIXED");
            fs.mkdirSync(fixedDir);
            for (let i = 0; i < N; i++) {
                fs.writeFileSync(path.join(lay.inDir, `src_${i}.txt`), `own-base-src-${i}\n`);
                fs.writeFileSync(path.join(lay.outDir, `src_${i}.txt`), `${OUT_MARKER}:base_src_${i}\n`);
            }
            const stagingDir = path.join(lay.stagingDir, "own-base");
            const stagingLink = path.join(lay.stagingDir, "out-base-link");
            fs.symlinkSync(lay.outDir, stagingLink);

            const beforeOut = snapshotTree(lay.outDir);
            const t0 = Date.now();
            const flipper = await startFlipper({
                mode: "dir",
                flipPath: lay.inDir,
                outTarget: lay.outDir,
                stagingDir,
                stagingLink,
            });
            let okCount = 0;
            let stolenIntoFixed = 0;
            const errCodes = {};
            try {
                await runConcurrent(N, 2, async (i) => {
                    try {
                        await runWorkspaceFileCall(
                            {
                                op: "move",
                                base: lay.inDir,
                                rootPath: lay.rootPath,
                                path: `src_${i}.txt`,
                                toBase: fixedDir,
                                toRootPath: lay.rootPath,
                                toPath: `dst_${i}.txt`,
                            },
                            lay.config,
                        );
                        okCount++;
                        const landed = path.join(fixedDir, `dst_${i}.txt`);
                        if (fs.existsSync(landed) && fs.readFileSync(landed, "utf8").includes(OUT_MARKER)) {
                            stolenIntoFixed++;
                        }
                    } catch (e) {
                        const c = e?.code || "ERR";
                        errCodes[c] = (errCodes[c] || 0) + 1;
                    }
                });
            } finally {
                await flipper.stop();
            }
            const afterOut = snapshotTree(lay.outDir);
            const diff = diffSnapshots(beforeOut, afterOut);
            const crossed = Math.max(stolenIntoFixed, diff.removed.length);
            logCase("base_move_source", { calls: N, okCount, crossed, stolenIntoFixed, outChanges: diff.totalChanges, errCodes, ms: Date.now() - t0 });
            assert.equal(crossed, 0, `base move (source) stole ${crossed} files from OUT`);
            assert.deepEqual(afterOut, beforeOut, `OUT mutated during base move (source): ${JSON.stringify(diff)}`);
        } finally {
            lay.cleanup();
        }
    });

    it("18. base: move (destination): never moves files into OUT when destination base alternates with symlink to OUT", async () => {
        const N = 100;
        const lay = createLayout("base-move-dst");
        try {
            const fixedDir = path.join(lay.rootPath, "FIXED");
            fs.mkdirSync(fixedDir);
            for (let i = 0; i < N; i++) {
                fs.writeFileSync(path.join(fixedDir, `s_${i}.txt`), `base-move-dst-payload-${i}\n`);
            }
            const stagingDir = path.join(lay.stagingDir, "own-base");
            const stagingLink = path.join(lay.stagingDir, "out-base-link");
            fs.symlinkSync(lay.outDir, stagingLink);

            const beforeOut = snapshotTree(lay.outDir);
            const t0 = Date.now();
            const flipper = await startFlipper({
                mode: "dir",
                flipPath: lay.inDir,
                outTarget: lay.outDir,
                stagingDir,
                stagingLink,
            });
            let okCount = 0;
            const errCodes = {};
            try {
                await runConcurrent(N, 2, async (i) => {
                    try {
                        await runWorkspaceFileCall(
                            {
                                op: "move",
                                base: fixedDir,
                                rootPath: lay.rootPath,
                                path: `s_${i}.txt`,
                                toBase: lay.inDir,
                                toRootPath: lay.rootPath,
                                toPath: `landed_${i}.txt`,
                            },
                            lay.config,
                        );
                        okCount++;
                    } catch (e) {
                        const c = e?.code || "ERR";
                        errCodes[c] = (errCodes[c] || 0) + 1;
                    }
                });
            } finally {
                await flipper.stop();
            }
            const afterOut = snapshotTree(lay.outDir);
            const diff = diffSnapshots(beforeOut, afterOut);
            const crossed = diff.added.length || (diff.totalChanges > 0 ? 1 : 0);
            logCase("base_move_dest", { calls: N, okCount, crossed, outChanges: diff.totalChanges, errCodes, ms: Date.now() - t0 });
            assert.equal(crossed, 0, `base move (dest) placed ${crossed} files inside OUT`);
            assert.deepEqual(afterOut, beforeOut, `OUT mutated during base move (dest): ${JSON.stringify(diff)}`);
        } finally {
            lay.cleanup();
        }
    });
});
