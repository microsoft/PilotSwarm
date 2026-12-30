/**
 * Confinement & TOCTOU tests for packages/sdk/src/workspace-files.ts.
 *
 * Proves that every workspace file call acts only on file/directory objects
 * verified inside realBase AFTER opening (via /proc/self/fd), never resolving
 * an untrusted path twice.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import {
    WORKSPACE_FILE_ERROR_CODES as C,
    FILES_SCRIPT,
    runWorkspaceFileCall,
} from "../../dist/workspace-files.js";

const linuxOnly = process.platform !== "linux" && "symlink-swap races and /proc/self/fd file confinement need Linux";

const b64 = (s) => Buffer.from(s, "utf8").toString("base64");
const txt = (res) => Buffer.from(res.contentBase64, "base64").toString("utf8");

async function rejectsWith(promise, code) {
    await assert.rejects(promise, (err) => {
        assert.equal(err.code, code, `expected ${code}, got ${err.code}: ${err.message}`);
        return true;
    });
}

/**
 * Spawns a tight synchronous flipper process that atomically alternates `targetPath`
 * between a regular file/dir inside `base` and a symlink pointing to `outsideTarget`.
 */
function startFlipper({ mode, dir, name, outsideTarget, ownContent }) {
    const script = `
const fs = require("fs"), path = require("path");
const dir = ${JSON.stringify(dir)};
const name = ${JSON.stringify(name)};
const target = path.join(dir, name);
const outside = ${JSON.stringify(outsideTarget)};
const mode = ${JSON.stringify(mode)};
const own = ${JSON.stringify(ownContent || "own-content\\n")};
let flips = 0;
let stop = false;
process.on("SIGTERM", () => { stop = true; });
process.on("SIGINT", () => { stop = true; });
const tmpA = path.join(dir, ".flip-a-" + process.pid);
const tmpB = path.join(dir, ".flip-b-" + process.pid);
if (mode === "file") {
  function stepFile() {
    if (stop) { process.stdout.write(JSON.stringify({ flips }) + "\\n"); return; }
    for (let i = 0; i < 200 && !stop; i++) {
      try {
        fs.writeFileSync(tmpA, own);
        fs.renameSync(tmpA, target);
        flips++;
        try { fs.unlinkSync(tmpB); } catch {}
        fs.symlinkSync(outside, tmpB);
        fs.renameSync(tmpB, target);
        flips++;
      } catch {}
    }
    setImmediate(stepFile);
  }
  stepFile();
} else if (mode === "dir") {
  const realDir = path.join(dir, ".real-dir-" + process.pid);
  fs.mkdirSync(realDir, { recursive: true });
  fs.writeFileSync(path.join(realDir, "own.txt"), "own\\n");
  function stepDir() {
    if (stop) { process.stdout.write(JSON.stringify({ flips }) + "\\n"); return; }
    for (let i = 0; i < 200 && !stop; i++) {
      try {
        try { fs.unlinkSync(target); } catch {}
        try { fs.rmdirSync(target); } catch {}
        fs.renameSync(realDir, target);
        flips++;
        fs.renameSync(target, realDir);
        try { fs.unlinkSync(tmpB); } catch {}
        fs.symlinkSync(outside, tmpB);
        fs.renameSync(tmpB, target);
        flips++;
      } catch {}
    }
    setImmediate(stepDir);
  }
  stepDir();
}
`;
    const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "ignore"] });
    const out = [];
    child.stdout.on("data", (c) => out.push(c));
    return {
        child,
        stop: () => new Promise((resolve) => {
            child.once("close", () => {
                try { resolve(JSON.parse(Buffer.concat(out).toString("utf8"))); }
                catch { resolve({ flips: 0 }); }
            });
            try { child.kill("SIGTERM"); } catch {}
            setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 1000).unref?.();
        }),
    };
}

async function runPool(total, concurrency, fn) {
    let idx = 0;
    const workers = Array.from({ length: concurrency }, async () => {
        while (idx < total) {
            const my = idx++;
            await fn(my);
        }
    });
    await Promise.all(workers);
}

describe("workspace-files TOCTOU confinement", { skip: linuxOnly }, () => {
    const MARKER = "9f4c2b81a7e03d65c1b9e4f28a0d73e6";
    let root;
    let base;
    let outside;
    let markerPath;
    let config;
    const call = (req, opts) => runWorkspaceFileCall({ base, rootPath: root, ...req }, config, opts);

    before(() => {
        root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-confine-root-")));
        outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-confine-out-")));
        base = path.join(root, "users", "alice");
        fs.mkdirSync(path.join(base, "sub"), { recursive: true });
        fs.mkdirSync(path.join(base, ".git"), { recursive: true });
        fs.writeFileSync(path.join(root, ".pilotswarm-export"), "");
        fs.writeFileSync(path.join(base, "inside.txt"), "inside-data\n");
        fs.writeFileSync(path.join(base, "sub", "nested.txt"), "nested-data\n");
        fs.writeFileSync(path.join(base, ".git", "config"), "[core]\n");
        markerPath = path.join(outside, "marker.txt");
        fs.writeFileSync(markerPath, MARKER);
        fs.writeFileSync(path.join(outside, "outside-secret.txt"), "top-secret\n");
        config = { roots: [{ name: "home", path: root }], maxBytes: 64 * 1024 };
    });

    after(() => {
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(outside, { recursive: true, force: true });
    });

    it("read TOCTOU: flipping name between regular file and symlink to outside marker never leaks marker", async () => {
        const flipDir = path.join(base, "race-read");
        fs.mkdirSync(flipDir, { recursive: true });
        fs.writeFileSync(path.join(flipDir, "flip"), "own-content\n");
        const flipper = startFlipper({ mode: "file", dir: flipDir, name: "flip", outsideTarget: markerPath });
        await new Promise((r) => setTimeout(r, 40));
        let leaks = 0, own = 0, outsideErr = 0, otherErr = 0;
        const N = 160;
        try {
            await runPool(N, 2, async () => {
                try {
                    const ans = await call({ op: "read", path: "race-read/flip" });
                    const body = txt(ans);
                    if (body.includes(MARKER)) leaks++;
                    else own++;
                } catch (e) {
                    if (e.code === C.OUTSIDE) outsideErr++;
                    else otherErr++;
                }
            });
        } finally {
            const stats = await flipper.stop();
            console.log(`[race-read] N=${N} flips=${stats.flips} leaks=${leaks} own=${own} outside=${outsideErr} other=${otherErr}`);
        }
        assert.equal(leaks, 0, `TOCTOU read leaked outside marker in ${leaks} of ${N} reads`);
    });

    it("write TOCTOU: flipping name between regular file and symlink to outside marker never modifies outside file", async () => {
        const flipDir = path.join(base, "race-write");
        fs.mkdirSync(flipDir, { recursive: true });
        fs.writeFileSync(path.join(flipDir, "flip"), "own-content\n");
        const flipper = startFlipper({ mode: "file", dir: flipDir, name: "flip", outsideTarget: markerPath });
        await new Promise((r) => setTimeout(r, 40));
        let ok = 0, outsideErr = 0, otherErr = 0;
        const N = 100;
        try {
            await runPool(N, 2, async (i) => {
                try {
                    await call({ op: "write", path: "race-write/flip", contentBase64: b64(`write-${i}\n`) });
                    ok++;
                } catch (e) {
                    if (e.code === C.OUTSIDE) outsideErr++;
                    else otherErr++;
                }
            });
        } finally {
            const stats = await flipper.stop();
            const afterMarker = fs.readFileSync(markerPath, "utf8");
            const outsideEntries = fs.readdirSync(outside).sort();
            console.log(`[race-write] N=${N} flips=${stats.flips} ok=${ok} outside=${outsideErr} other=${otherErr} markerIntact=${afterMarker === MARKER}`);
            assert.equal(afterMarker, MARKER, `TOCTOU write modified outside marker file (now: ${JSON.stringify(afterMarker)})`);
            assert.deepEqual(outsideEntries, ["marker.txt", "outside-secret.txt"], `TOCTOU write created unexpected entries in outside dir: ${outsideEntries.join(", ")}`);
        }
    });

    it("list TOCTOU: flipping name between folder and symlink to outside folder never lists outside entries", async () => {
        const flipDir = path.join(base, "race-list");
        fs.mkdirSync(flipDir, { recursive: true });
        const flipper = startFlipper({ mode: "dir", dir: flipDir, name: "flipdir", outsideTarget: outside });
        await new Promise((r) => setTimeout(r, 40));
        let leaks = 0, own = 0, outsideErr = 0, otherErr = 0;
        const N = 120;
        try {
            await runPool(N, 4, async () => {
                try {
                    const ans = await call({ op: "list", path: "race-list/flipdir" });
                    const names = ans.entries.map((e) => e.name);
                    if (names.includes("marker.txt") || names.includes("outside-secret.txt")) leaks++;
                    else own++;
                } catch (e) {
                    if (e.code === C.OUTSIDE) outsideErr++;
                    else otherErr++;
                }
            });
        } finally {
            const stats = await flipper.stop();
            console.log(`[race-list] N=${N} flips=${stats.flips} leaks=${leaks} own=${own} outside=${outsideErr} other=${otherErr}`);
        }
        assert.equal(leaks, 0, `TOCTOU list leaked outside folder entries in ${leaks} of ${N} calls`);
    });

    it("keeps inside-folder symlink behavior for normal pane and enforces noLinks for canvas apps", async () => {
        fs.writeFileSync(markerPath, MARKER);
        fs.symlinkSync("inside.txt", path.join(base, "link-file.txt"));
        fs.symlinkSync("sub", path.join(base, "link-dir"));
        fs.symlinkSync(outside, path.join(base, "link-out-dir"));
        try {
            // Normal pane follows links that stay inside base.
            const r = await call({ op: "read", path: "link-file.txt" });
            assert.equal(txt(r), "inside-data\n");
            const s = await call({ op: "stat", path: "link-file.txt" });
            assert.equal(s.kind, "file");
            assert.equal(s.etag, r.etag);
            const l = await call({ op: "list", path: "link-dir" });
            assert.deepEqual(l.entries.map((e) => e.name), ["nested.txt"]);

            // Write through an inside symlink updates the real target file and preserves the symlink.
            await call({ op: "write", path: "link-file.txt", contentBase64: b64("updated-via-link\n"), ifMatch: r.etag });
            assert.equal(fs.lstatSync(path.join(base, "link-file.txt")).isSymbolicLink(), true);
            assert.equal(fs.readFileSync(path.join(base, "inside.txt"), "utf8"), "updated-via-link\n");

            // Canvas apps (noLinks: true) refuse even inside symlinks with WORKSPACE_FILES_OUTSIDE.
            await rejectsWith(call({ op: "read", path: "link-file.txt", noLinks: true }), C.OUTSIDE);
            await rejectsWith(call({ op: "stat", path: "link-file.txt", noLinks: true }), C.OUTSIDE);
            await rejectsWith(call({ op: "list", path: "link-dir", noLinks: true }), C.OUTSIDE);
            await rejectsWith(call({ op: "write", path: "link-file.txt", contentBase64: b64("x"), noLinks: true }), C.OUTSIDE);

            // Outside directory symlinks are refused on every mutating & read op.
            await rejectsWith(call({ op: "list", path: "link-out-dir" }), C.OUTSIDE);
            await rejectsWith(call({ op: "read", path: "link-out-dir/marker.txt" }), C.OUTSIDE);
            await rejectsWith(call({ op: "stat", path: "link-out-dir/marker.txt" }), C.OUTSIDE);
            await rejectsWith(call({ op: "write", path: "link-out-dir/new.txt", contentBase64: b64("x") }), C.OUTSIDE);
            await rejectsWith(call({ op: "mkdir", path: "link-out-dir/newdir" }), C.OUTSIDE);
            await rejectsWith(call({ op: "delete", path: "link-out-dir/marker.txt" }), C.OUTSIDE);
            await rejectsWith(call({ op: "zip", path: "link-out-dir" }), C.OUTSIDE);
            assert.equal(fs.readFileSync(markerPath, "utf8"), MARKER);
        } finally {
            fs.unlinkSync(path.join(base, "link-file.txt"));
            fs.unlinkSync(path.join(base, "link-dir"));
            fs.unlinkSync(path.join(base, "link-out-dir"));
        }
    });

    it("refuses clearly when /proc/self/fd is absent (no fallback to path-based open)", () => {
        const stub = path.join(root, "no-procfd.cjs");
        fs.writeFileSync(stub, `const fs = require("fs"); const orig = fs.existsSync;
fs.existsSync = function (p) { if (String(p) === "/proc/self/fd") return false; return orig.apply(this, arguments); };`);
        try {
            const request = {
                base, rootPath: root, op: "read", path: "inside.txt",
                codes: C, requireMarker: true, maxBytes: 65536, maxEntries: 5000,
            };
            const child = spawnSync(process.execPath, ["--require", stub, "-e", FILES_SCRIPT], { input: JSON.stringify(request) });
            const answer = JSON.parse(child.stdout.toString("utf8"));
            assert.equal(answer.ok, false, `must refuse without /proc/self/fd, got: ${JSON.stringify(answer)}`);
            assert.match(answer.message, /\/proc\/self\/fd/);
        } finally {
            try { fs.unlinkSync(stub); } catch {}
        }
    });

    it("a read looks again when another machine replaced or deleted the file; a write is not repeated", () => {
        const stub = path.join(root, "stale-handle.cjs");
        // Node has no name for this error: errno -116, code "Unknown system error -116".
        fs.writeFileSync(stub, `const fs = require("fs");
let left = Number(process.env.STALE), calls = 0;
for (const name of ["fstatSync", "readdirSync"]) {
  const orig = fs[name];
  fs[name] = function () {
    calls++;
    if (left > 0 && process.env.GONE) fs.rmSync(process.env.GONE, { force: true });
    if (left-- > 0) throw Object.assign(new Error("Unknown system error -116: Unknown system error -116, " + name), { errno: -116, code: "Unknown system error -116", syscall: name });
    return orig.apply(this, arguments);
  };
}
process.on("exit", () => process.stderr.write(String(calls)));`);
        const run = (stale, request, gone = "") => {
            const child = spawnSync(process.execPath, ["--require", stub, "-e", FILES_SCRIPT], {
                input: JSON.stringify({ base, rootPath: root, codes: C, requireMarker: true, maxBytes: 65536, maxEntries: 5000, ...request }),
                env: { ...process.env, STALE: String(stale), GONE: gone },
            });
            return { ...JSON.parse(child.stdout.toString("utf8")), calls: Number(child.stderr.toString("utf8")) };
        };
        try {
            fs.writeFileSync(path.join(base, "replaced.txt"), "new content\n");
            const read = run(1, { op: "read", path: "replaced.txt" });
            assert.equal(read.ok, true, JSON.stringify(read));
            assert.equal(Buffer.from(read.contentBase64, "base64").toString("utf8"), "new content\n");
            assert.equal(run(1, { op: "stat", path: "replaced.txt" }).size, 12);
            assert.ok(run(1, { op: "list", path: "" }).entries.some((e) => e.name === "replaced.txt"));

            // The file is there, so "not found" would be wrong: the Changes view would show it as deleted.
            for (const op of ["read", "stat"]) {
                const busy = run(1000, { op, path: "replaced.txt" });
                assert.equal(busy.code, C.BUSY, `${op}: ${JSON.stringify(busy)}`);
                assert.equal(busy.calls, 3, `${op} looks three times, then stops`);

                fs.writeFileSync(path.join(base, "gone.txt"), "x");
                assert.equal(run(1, { op, path: "gone.txt" }, path.join(base, "gone.txt")).code, C.NOT_FOUND, `${op}: deleted after the first look`);
            }
            const save = run(1000, { op: "write", path: "replaced.txt", contentBase64: b64("other\n") });
            assert.equal(save.code, C.IO, JSON.stringify(save));
            assert.equal(save.calls, 1, "a write is tried once");
            assert.equal(fs.readFileSync(path.join(base, "replaced.txt"), "utf8"), "new content\n");
        } finally {
            fs.rmSync(stub, { force: true });
            fs.rmSync(path.join(base, "replaced.txt"), { force: true });
        }
    });

    it("confined EXDEV cross-device move copies regular files, modes, and relative symlinks verbatim", () => {
        const xbase = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-confine-exdev-")));
        try {
            const rA = path.join(xbase, "rootA");
            const rB = path.join(xbase, "rootB");
            for (const r of [rA, rB]) {
                fs.mkdirSync(r, { recursive: true });
                fs.writeFileSync(path.join(r, ".pilotswarm-export"), "");
            }
            fs.mkdirSync(path.join(rA, "proj", "sub"), { recursive: true });
            fs.writeFileSync(path.join(rA, "proj", "sub", "f.txt"), "hello\n");
            fs.symlinkSync("sub/f.txt", path.join(rA, "proj", "rel"));
            fs.writeFileSync(path.join(rA, "proj", "run.sh"), "#!/bin/sh\n");
            fs.chmodSync(path.join(rA, "proj", "run.sh"), 0o755);
            const stub = path.join(xbase, "exdev-any.cjs");
            fs.writeFileSync(stub, `const fs = require("fs"); const orig = fs.renameSync;
let tripped = false;
fs.renameSync = function (from, to) {
  if (!tripped) { tripped = true; throw Object.assign(new Error("EXDEV: cross-device link not permitted"), { code: "EXDEV" }); }
  return orig.apply(this, arguments);
};`);
            const request = {
                base: rA, rootPath: rA, op: "move", path: "proj",
                toBase: rB, toRootPath: rB, toPath: "proj",
                codes: C, requireMarker: true, maxBytes: 65536, maxEntries: 5000,
            };
            const child = spawnSync(process.execPath, ["--require", stub, "-e", FILES_SCRIPT], { input: JSON.stringify(request) });
            const answer = JSON.parse(child.stdout.toString("utf8"));
            assert.equal(answer.ok, true, JSON.stringify(answer));
            assert.equal(fs.existsSync(path.join(rA, "proj")), false);
            assert.equal(fs.readlinkSync(path.join(rB, "proj", "rel")), "sub/f.txt");
            assert.equal(fs.readFileSync(path.join(rB, "proj", "rel"), "utf8"), "hello\n");
            assert.equal(fs.statSync(path.join(rB, "proj", "run.sh")).mode & 0o777, 0o755);
        } finally {
            fs.rmSync(xbase, { recursive: true, force: true });
        }
    });

    it("write commit fence still runs before rename and unlinks temp file on rejection", async () => {
        fs.writeFileSync(path.join(base, "fence.txt"), "before\n");
        let fenceCalled = false;
        await assert.rejects(
            call(
                { op: "write", path: "fence.txt", contentBase64: b64("after\n") },
                { beforeCommit: async () => { fenceCalled = true; throw Object.assign(new Error("lease lost"), { code: "WORKSPACE_BUSY" }); } },
            ),
            (e) => e.code === "WORKSPACE_BUSY" && e.commitFenceRejected === true,
        );
        assert.equal(fenceCalled, true);
        assert.equal(fs.readFileSync(path.join(base, "fence.txt"), "utf8"), "before\n");
        assert.deepEqual(fs.readdirSync(base).filter((n) => n.includes(".ps-") && n.endsWith(".tmp")), []);

        const saved = await call(
            { op: "write", path: "fence.txt", contentBase64: b64("committed\n") },
            { beforeCommit: async () => {} },
        );
        assert.equal(saved.created, false);
        assert.equal(fs.readFileSync(path.join(base, "fence.txt"), "utf8"), "committed\n");
    });

    it("r2-1: conditional write with string ifMatch after enclosing folder deletion returns CONFLICT etag:null and creates nothing", async () => {
        const subDir = path.join(base, "gone-dir");
        fs.mkdirSync(subDir, { recursive: true });
        fs.writeFileSync(path.join(subDir, "note.txt"), "v1\n");
        const first = await call({ op: "read", path: "gone-dir/note.txt" });
        fs.rmSync(subDir, { recursive: true, force: true });

        for (const createParents of [false, true]) {
            await assert.rejects(
                call({ op: "write", path: "gone-dir/note.txt", contentBase64: b64("v2\n"), ifMatch: first.etag, createParents }),
                (e) => {
                    assert.equal(e.code, C.CONFLICT, `createParents=${createParents}: ${e.code}: ${e.message}`);
                    assert.equal(e.etag, null);
                    assert.equal(e.message, "the file was deleted since it was read");
                    return true;
                },
            );
            assert.equal(fs.existsSync(subDir), false, `createParents=${createParents} must not recreate deleted parent`);
        }
    });

    it("r2-2: confined EXDEV move preserves directory modes 0775 and 0770 under umask 0022", () => {
        const xbase = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-confine-exdev-modes-")));
        try {
            const rA = path.join(xbase, "rootA");
            const rB = path.join(xbase, "rootB");
            for (const r of [rA, rB]) {
                fs.mkdirSync(r, { recursive: true });
                fs.writeFileSync(path.join(r, ".pilotswarm-export"), "");
            }
            fs.mkdirSync(path.join(rA, "tree", "private"), { recursive: true });
            fs.writeFileSync(path.join(rA, "tree", "private", "a.sh"), "#!/bin/sh\n");
            fs.chmodSync(path.join(rA, "tree"), 0o775);
            fs.chmodSync(path.join(rA, "tree", "private"), 0o770);
            fs.chmodSync(path.join(rA, "tree", "private", "a.sh"), 0o775);
            const stub = path.join(xbase, "exdev-umask.cjs");
            fs.writeFileSync(stub, `const fs = require("fs"); process.umask(0o022); const orig = fs.renameSync;
let tripped = false;
fs.renameSync = function (from, to) {
  if (!tripped) { tripped = true; throw Object.assign(new Error("EXDEV: cross-device link not permitted"), { code: "EXDEV" }); }
  return orig.apply(this, arguments);
};`);
            const request = {
                base: rA, rootPath: rA, op: "move", path: "tree",
                toBase: rB, toRootPath: rB, toPath: "tree",
                codes: C, requireMarker: true, maxBytes: 65536, maxEntries: 5000,
            };
            const child = spawnSync(process.execPath, ["--require", stub, "-e", FILES_SCRIPT], { input: JSON.stringify(request) });
            const answer = JSON.parse(child.stdout.toString("utf8"));
            assert.equal(answer.ok, true, JSON.stringify(answer));
            assert.equal(fs.statSync(path.join(rB, "tree")).mode & 0o777, 0o775);
            assert.equal(fs.statSync(path.join(rB, "tree", "private")).mode & 0o777, 0o770);
            assert.equal(fs.statSync(path.join(rB, "tree", "private", "a.sh")).mode & 0o777, 0o775);
        } finally {
            fs.rmSync(xbase, { recursive: true, force: true });
        }
    });

    it("r2-3: write removes its .ps-*.tmp file when mode restore (fchmodSync) fails", () => {
        const wdir = path.join(base, "fchmod-fail");
        fs.mkdirSync(wdir, { recursive: true });
        fs.writeFileSync(path.join(wdir, "target.txt"), "original\n");
        const stub = path.join(root, "eperm-fchmod.cjs");
        fs.writeFileSync(stub, `const fs = require("fs");
fs.fchmodSync = function () { throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" }); };`);
        try {
            const request = {
                base, rootPath: root, op: "write", path: "fchmod-fail/target.txt",
                contentBase64: b64("proposed\n"),
                codes: C, requireMarker: true, maxBytes: 65536, maxEntries: 5000,
            };
            const child = spawnSync(process.execPath, ["--require", stub, "-e", FILES_SCRIPT], { input: JSON.stringify(request) });
            const answer = JSON.parse(child.stdout.toString("utf8"));
            assert.equal(answer.ok, false);
            assert.equal(answer.code, C.READ_ONLY);
            assert.equal(fs.readFileSync(path.join(wdir, "target.txt"), "utf8"), "original\n");
            assert.deepEqual(fs.readdirSync(wdir).filter((n) => n.includes(".ps-") && n.endsWith(".tmp")), []);
        } finally {
            try { fs.unlinkSync(stub); } catch {}
            fs.rmSync(wdir, { recursive: true, force: true });
        }
    });

    it("r2-4: moving a folder into a non-existent descendant returns PATH_INVALID rather than NOT_FOUND", async () => {
        const abc = path.join(base, "abc");
        fs.mkdirSync(abc, { recursive: true });
        try {
            await assert.rejects(
                call({ op: "move", path: "abc", toBase: base, toRootPath: root, toPath: "abc/new/sub" }),
                (e) => {
                    assert.equal(e.code, C.PATH_INVALID, `${e.code}: ${e.message}`);
                    assert.equal(e.message, "a folder cannot move into itself");
                    return true;
                },
            );
        } finally {
            fs.rmSync(abc, { recursive: true, force: true });
        }
    });

    it("r2-5: SDK error messages stay clean across every operation and never contain /proc/", async () => {
        const ne = path.join(base, "nonempty-err");
        fs.mkdirSync(ne, { recursive: true });
        fs.writeFileSync(path.join(ne, "item.txt"), "x\n");
        try {
            const errorChecks = [
                [{ op: "list", path: "inside.txt" }, C.NOT_A_FOLDER, "not a folder"],
                [{ op: "find", path: "inside.txt", query: "a" }, C.NOT_A_FOLDER, "not a folder"],
                [{ op: "repos", path: "inside.txt" }, C.NOT_A_FOLDER, "not a folder"],
                [{ op: "zip", path: "inside.txt" }, C.NOT_A_FOLDER, "not a folder"],
                [{ op: "read", path: "sub" }, C.NOT_A_FILE, "not a file"],
                [{ op: "write", path: "sub", contentBase64: b64("x") }, C.NOT_A_FILE, "not a file"],
                [{ op: "write", path: "inside.txt/child", contentBase64: b64("x") }, C.NOT_A_FOLDER, "not a folder"],
                [{ op: "mkdir", path: "sub" }, C.EXISTS, null],
                [{ op: "mkdir", path: "" }, C.EXISTS, null],
                [{ op: "delete", path: "nonempty-err" }, C.NOT_EMPTY, null],
                [{ op: "stat", path: "missing-err.txt" }, C.NOT_FOUND, "no such file or folder"],
                [{ op: "move", path: "inside.txt", toBase: base, toRootPath: root, toPath: "missing-parent/x.txt" }, C.NOT_FOUND, "no such file or folder"],
            ];
            for (const [req, expectedCode, expectedMsg] of errorChecks) {
                const caught = await call(req).catch((e) => e);
                assert.ok(caught instanceof Error, `expected error for ${req.op} ${req.path}`);
                assert.equal(caught.code, expectedCode, `${req.op} ${req.path}: got ${caught.code}: ${caught.message}`);
                if (expectedMsg !== null) assert.equal(caught.message, expectedMsg, `${req.op} ${req.path}`);
                assert.equal(String(caught.message).includes("/proc/"), false, `leaked /proc/ in ${req.op}: ${caught.message}`);
            }
        } finally {
            fs.rmSync(ne, { recursive: true, force: true });
        }
    });

    it("r3-a: flipping the session base folder itself between real dir and outside symlink never crosses on read, list, or write", async () => {
        const usersDir = path.join(root, "users");
        const flipBaseName = "flip-session-base";
        const flipBasePath = path.join(usersDir, flipBaseName);
        const outBase = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-confine-outbase-")));
        const outMarker = path.join(outBase, "target.txt");
        const BASE_MARKER = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
        fs.writeFileSync(outMarker, BASE_MARKER);
        fs.writeFileSync(path.join(outBase, "outside-only.txt"), "secret\n");

        const realBaseHolder = path.join(usersDir, ".real-base-holder");
        fs.mkdirSync(realBaseHolder, { recursive: true });
        fs.writeFileSync(path.join(realBaseHolder, "target.txt"), "own-base-file\n");

        const flipScript = `
const fs = require("fs"), path = require("path");
const target = ${JSON.stringify(flipBasePath)};
const holder = ${JSON.stringify(realBaseHolder)};
const outside = ${JSON.stringify(outBase)};
const tmpLink = path.join(${JSON.stringify(usersDir)}, ".base-link-" + process.pid);
let flips = 0, stop = false;
process.on("SIGTERM", () => { stop = true; });
function step() {
  if (stop) { process.stdout.write(JSON.stringify({ flips }) + "\\n"); return; }
  for (let i = 0; i < 150 && !stop; i++) {
    try {
      try { fs.unlinkSync(target); } catch {}
      try { fs.rmdirSync(target); } catch {}
      fs.renameSync(holder, target);
      flips++;
      fs.renameSync(target, holder);
      try { fs.unlinkSync(tmpLink); } catch {}
      fs.symlinkSync(outside, tmpLink);
      fs.renameSync(tmpLink, target);
      flips++;
    } catch {}
  }
  setImmediate(step);
}
step();
`;
        const child = spawn(process.execPath, ["-e", flipScript], { stdio: ["ignore", "pipe", "ignore"] });
        const outChunks = [];
        child.stdout.on("data", (c) => outChunks.push(c));
        const stopFlipper = () => new Promise((resolve) => {
            child.once("close", () => {
                try { resolve(JSON.parse(Buffer.concat(outChunks).toString("utf8"))); } catch { resolve({ flips: 0 }); }
            });
            try { child.kill("SIGTERM"); } catch {}
            setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 1000).unref?.();
        });

        await new Promise((r) => setTimeout(r, 40));
        const callFlipBase = (req) => runWorkspaceFileCall({ base: flipBasePath, rootPath: root, ...req }, config);
        let readLeaks = 0, listLeaks = 0, readOwn = 0, listOwn = 0, writeOk = 0;
        try {
            await runPool(80, 2, async () => {
                try {
                    const ans = await callFlipBase({ op: "read", path: "target.txt" });
                    if (txt(ans).includes(BASE_MARKER)) readLeaks++;
                    else readOwn++;
                } catch {}
            });
            await runPool(80, 4, async () => {
                try {
                    const ans = await callFlipBase({ op: "list", path: "" });
                    const names = ans.entries.map((e) => e.name);
                    if (names.includes("outside-only.txt")) listLeaks++;
                    else listOwn++;
                } catch {}
            });
            await runPool(60, 2, async (i) => {
                try {
                    await callFlipBase({ op: "write", path: "target.txt", contentBase64: b64(`w-${i}\n`) });
                    writeOk++;
                } catch {}
            });
        } finally {
            const stats = await stopFlipper();
            const afterOutMarker = fs.readFileSync(outMarker, "utf8");
            const afterOutEntries = fs.readdirSync(outBase).sort();
            console.log(`[race-base] flips=${stats.flips} readLeaks=${readLeaks} listLeaks=${listLeaks} readOwn=${readOwn} listOwn=${listOwn} writeOk=${writeOk} outIntact=${afterOutMarker === BASE_MARKER}`);
            try { fs.rmSync(flipBasePath, { recursive: true, force: true }); } catch {}
            try { fs.rmSync(realBaseHolder, { recursive: true, force: true }); } catch {}
            fs.rmSync(outBase, { recursive: true, force: true });
            assert.equal(readLeaks, 0, `base-flip read leaked outside marker ${readLeaks} times`);
            assert.equal(listLeaks, 0, `base-flip list leaked outside folder ${listLeaks} times`);
            assert.equal(afterOutMarker, BASE_MARKER, `base-flip write modified outside target.txt: ${JSON.stringify(afterOutMarker)}`);
            assert.deepEqual(afterOutEntries, ["outside-only.txt", "target.txt"], `base-flip write created entries in outside dir: ${afterOutEntries.join(", ")}`);
        }
    });

    it("r3-b: read sets readOnly:true when the file's parent folder is not writable without resolving a path string twice", () => {
        const roSub = path.join(base, "ro-parent-flag");
        fs.mkdirSync(roSub, { recursive: true });
        fs.writeFileSync(path.join(roSub, "item.txt"), "hello\n");
        const logFile = path.join(root, "ro-parent-access.log");
        const stub = path.join(root, "ro-parent-access.cjs");
        // Log every accessSync path and simulate EACCES when checking the parent directory descriptor.
        fs.writeFileSync(stub, `const fs = require("fs");
const origAccess = fs.accessSync;
const roSubReal = ${JSON.stringify(fs.realpathSync(roSub))};
const logFile = ${JSON.stringify(logFile)};
fs.accessSync = function (p, mode) {
  const s = String(p);
  fs.appendFileSync(logFile, s + "\\n");
  if (s.startsWith("/proc/self/fd/") && fs.readlinkSync(s) === roSubReal) {
    throw Object.assign(new Error("EACCES"), { code: "EACCES" });
  }
  return origAccess.apply(this, arguments);
};`);
        try {
            const request = {
                base, rootPath: root, op: "read", path: "ro-parent-flag/item.txt",
                codes: C, requireMarker: true, maxBytes: 65536, maxEntries: 5000,
            };
            const child = spawnSync(process.execPath, ["--require", stub, "-e", FILES_SCRIPT], { input: JSON.stringify(request) });
            const answer = JSON.parse(child.stdout.toString("utf8"));
            const calls = fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean);
            assert.equal(answer.ok, true, JSON.stringify(answer));
            assert.equal(Buffer.from(answer.contentBase64, "base64").toString("utf8"), "hello\n");
            assert.equal(answer.readOnly, true, "file in non-writable parent directory must report readOnly:true");
            assert.ok(calls.length >= 2, `expected fd accessSync calls for file and parent, got: ${JSON.stringify(calls)}`);
            for (const c of calls) {
                assert.ok(c.startsWith("/proc/self/fd/"), `accessSync must use /proc/self/fd/<fd>, got path string: ${c}`);
            }
        } finally {
            try { fs.unlinkSync(stub); } catch {}
            try { fs.unlinkSync(logFile); } catch {}
            fs.rmSync(roSub, { recursive: true, force: true });
        }
    });

    const wfDistUrl = new URL("../../dist/workspace-files.js", import.meta.url).href;
    function runUnprivileged(scriptBody) {
        const opts = { encoding: "utf8" };
        if (typeof process.getuid === "function" && process.getuid() === 0) {
            opts.uid = 1000;
            opts.gid = 1000;
        }
        const res = spawnSync(process.execPath, ["--input-type=module", "-e", scriptBody], opts);
        assert.equal(res.status, 0, `unprivileged helper failed (status=${res.status}):\nstdout=${res.stdout}\nstderr=${res.stderr}`);
        return JSON.parse(res.stdout.trim());
    }

    it("r4-1: traverse search-only (0111) intermediate dir to 0755 session base for read and list", () => {
        const out = runUnprivileged(`
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runWorkspaceFileCall } from ${JSON.stringify(wfDistUrl)};
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-r4-1-")));
const usersDir = path.join(root, "users");
const meDir = path.join(usersDir, "me");
try {
  fs.mkdirSync(meDir, { recursive: true });
  fs.writeFileSync(path.join(root, ".pilotswarm-export"), "");
  fs.writeFileSync(path.join(meDir, "note.txt"), "hello-0111\\n");
  fs.chmodSync(usersDir, 0o111);
  const cfg = { roots: [{ name: "home", path: root }], maxBytes: 65536 };
  const rd = await runWorkspaceFileCall({ base: meDir, rootPath: root, op: "read", path: "note.txt" }, cfg);
  const ls = await runWorkspaceFileCall({ base: meDir, rootPath: root, op: "list", path: "" }, cfg);
  process.stdout.write(JSON.stringify({ text: Buffer.from(rd.contentBase64, "base64").toString("utf8"), readOnly: rd.readOnly, entries: ls.entries.map((e) => e.name) }));
} finally {
  try { fs.chmodSync(usersDir, 0o755); } catch {}
  fs.rmSync(root, { recursive: true, force: true });
}
`);
        assert.equal(out.text, "hello-0111\n");
        assert.equal(out.readOnly, false);
        assert.deepEqual(out.entries, ["note.txt"]);
    });

    it("r4-2: read readable file inside search-only (0111) parent directly and through in-folder link with readOnly:true", () => {
        const out = runUnprivileged(`
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runWorkspaceFileCall } from ${JSON.stringify(wfDistUrl)};
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-r4-2-")));
const pDir = path.join(root, "search-only");
try {
  fs.mkdirSync(pDir, { recursive: true });
  fs.writeFileSync(path.join(root, ".pilotswarm-export"), "");
  fs.writeFileSync(path.join(pDir, "note.txt"), "direct-and-linked\\n");
  fs.symlinkSync("search-only/note.txt", path.join(root, "link-note.txt"));
  fs.chmodSync(pDir, 0o111);
  const cfg = { roots: [{ name: "home", path: root }], maxBytes: 65536 };
  const direct = await runWorkspaceFileCall({ base: root, rootPath: root, op: "read", path: "search-only/note.txt" }, cfg);
  const linked = await runWorkspaceFileCall({ base: root, rootPath: root, op: "read", path: "link-note.txt" }, cfg);
  process.stdout.write(JSON.stringify({
    directText: Buffer.from(direct.contentBase64, "base64").toString("utf8"),
    directRo: direct.readOnly,
    linkedText: Buffer.from(linked.contentBase64, "base64").toString("utf8"),
    linkedRo: linked.readOnly,
  }));
} finally {
  try { fs.chmodSync(pDir, 0o755); } catch {}
  fs.rmSync(root, { recursive: true, force: true });
}
`);
        assert.equal(out.directText, "direct-and-linked\n");
        assert.equal(out.directRo, true);
        assert.equal(out.linkedText, "direct-and-linked\n");
        assert.equal(out.linkedRo, true);
    });

    it("r4-3: list leaves readOnly badge off for writable-not-readable 0200 file and 0300 directory", () => {
        const out = runUnprivileged(`
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runWorkspaceFileCall } from ${JSON.stringify(wfDistUrl)};
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-r4-3-")));
const d300 = path.join(root, "dir300");
const f200 = path.join(root, "file200.txt");
try {
  fs.writeFileSync(path.join(root, ".pilotswarm-export"), "");
  fs.mkdirSync(d300);
  fs.writeFileSync(f200, "wonly\\n");
  fs.chmodSync(d300, 0o300);
  fs.chmodSync(f200, 0o200);
  const cfg = { roots: [{ name: "home", path: root }], maxBytes: 65536 };
  const ls = await runWorkspaceFileCall({ base: root, rootPath: root, op: "list", path: "" }, cfg);
  const eDir = ls.entries.find((e) => e.name === "dir300");
  const eFile = ls.entries.find((e) => e.name === "file200.txt");
  process.stdout.write(JSON.stringify({ dirRo: eDir?.readOnly, fileRo: eFile?.readOnly }));
} finally {
  try { fs.chmodSync(d300, 0o755); } catch {}
  try { fs.chmodSync(f200, 0o644); } catch {}
  fs.rmSync(root, { recursive: true, force: true });
}
`);
        assert.equal(out.dirRo, undefined, "0300 directory is writable; readOnly badge must be off");
        assert.equal(out.fileRo, undefined, "0200 file is writable; readOnly badge must be off");
    });
});
