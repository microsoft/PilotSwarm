/**
 * Unit 4 Part C tests: Artifact tools on managed sessions — trusted-control
 * classification (M8a), open-time per-component O_NOFOLLOW confinement without
 * TOCTOU (M8b), Unit 3 writer plan + crash-safe journaling (M8c), and never
 * swallowing lease release errors (m7).
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
    InMemoryManagedToolCallJournalStore,
    InMemoryToolsSandboxWriterLeaseStore,
} from "../../dist/testing/index.js";
import {
    createArtifactTools,
    ARTIFACT_TRUSTED_CONTROL_TOOL_NAMES,
} from "../../dist/artifact-tools.js";

const linuxOnly = process.platform !== "linux" && "managed artifact file access needs Linux";

describe("Unit 4C: Artifact tools on managed sessions (M8, m7)", () => {
    const cleanups = [];

    afterEach(async () => {
        while (cleanups.length > 0) {
            const fn = cleanups.pop();
            await fn().catch(() => {});
        }
    });

    function makeArtifactFixture() {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-u4c-art-"));
        const cartDir = path.join(tmpDir, "cart");
        const roDir = path.join(tmpDir, "docs");
        const homeDir = path.join(tmpDir, "home");
        const outsideDir = path.join(tmpDir, "outside");
        fs.mkdirSync(path.join(cartDir, "sub"), { recursive: true });
        fs.mkdirSync(roDir, { recursive: true });
        fs.mkdirSync(homeDir, { recursive: true });
        fs.mkdirSync(outsideDir, { recursive: true });
        fs.writeFileSync(path.join(cartDir, "sub", "data.txt"), "cart-data\n", "utf8");
        fs.writeFileSync(path.join(outsideDir, "secret.txt"), "TOP-SECRET\n", "utf8");
        cleanups.push(async () => fs.rmSync(tmpDir, { recursive: true, force: true }));

        const workspace = {
            workspaceRef: "wsref:box-42",
            revision: "wrev-1",
            folders: [
                { name: "work", sourceRef: "src:cart", checkoutRef: "chk:cart-9", readOnly: false, required: true },
                { name: "docs", sourceRef: "src:docs", checkoutRef: "chk:docs-1", readOnly: true, required: false },
                { name: "home", sourceRef: "src:home", checkoutRef: null, readOnly: false, required: false },
            ],
            workingDirectory: { folder: "work", relativePath: "" },
        };

        const stored = new Map();
        const blobStore = {
            uploadArtifact: async (sid, filename, content) => {
                const body = Buffer.isBuffer(content) ? content : Buffer.from(String(content), "utf8");
                stored.set(`${sid}/${filename}`, body);
                return { filename, sha256: "abc123", sizeBytes: body.length, contentType: "text/plain", isBinary: false };
            },
            uploadArtifactFromFile: async (sid, filename, filePath) => {
                const body = fs.readFileSync(filePath);
                stored.set(`${sid}/${filename}`, body);
                return { filename, sha256: "abc123", sizeBytes: body.length, contentType: "text/plain", isBinary: false };
            },
            downloadArtifact: async (sid, filename) => {
                const body = stored.get(`${sid}/${filename}`) ?? Buffer.from("artifact-payload\n");
                return { filename, body, sha256: "abc123", sizeBytes: body.length, contentType: "text/plain", isBinary: false };
            },
            listArtifacts: async () => [],
        };

        const journal = new InMemoryManagedToolCallJournalStore();
        const writerLeases = new InMemoryToolsSandboxWriterLeaseStore();
        const tools = createArtifactTools({ blobStore });
        const writeArtifact = tools.find((t) => t.name === "write_artifact");
        const readArtifact = tools.find((t) => t.name === "read_artifact");
        const listArtifacts = tools.find((t) => t.name === "list_artifacts");

        const makeContext = (overrides = {}) => ({
            durableSessionId: "sess-1",
            toolCallId: "tc-art-1",
            toolsSandboxArtifacts: {
                bindingKind: "shared",
                workspace,
                folderRoots: {
                    work: cartDir,
                    docs: roDir,
                    home: homeDir,
                },
                authorizedRoots: [cartDir, roDir, homeDir],
                writerLeases,
                journal,
                holder: {
                    sandboxId: "box-42",
                    sessionId: "sess-1",
                    lifetimeId: "life-1",
                    role: "agent",
                    allocationId: "alloc-1",
                    startId: "start-1",
                    leaseEpoch: 1,
                },
                ...overrides,
            },
        });

        return { tmpDir, cartDir, roDir, homeDir, outsideDir, workspace, stored, blobStore, journal, writerLeases, writeArtifact, readArtifact, listArtifacts, makeContext };
    }

    it("M8a: artifact tools carry explicit trusted-control classification", () => {
        const { writeArtifact, readArtifact, listArtifacts } = makeArtifactFixture();
        assert.deepEqual([...ARTIFACT_TRUSTED_CONTROL_TOOL_NAMES].sort(), ["list_artifacts", "read_artifact", "write_artifact"]);
        assert.equal(writeArtifact.sandboxTrustedControl, true);
        assert.equal(readArtifact.sandboxTrustedControl, true);
        assert.equal(listArtifacts.sandboxTrustedControl, true);
    });

    it("M8b: open-time per-component O_NOFOLLOW rejects intermediate and final symlinks on both fromFile and toFile", { skip: linuxOnly }, async () => {
        const { cartDir, outsideDir, writeArtifact, readArtifact, makeContext } = makeArtifactFixture();

        // Intermediate directory symlink pointing outside authorized root.
        fs.symlinkSync(outsideDir, path.join(cartDir, "sublink"));
        // Final file symlink pointing outside authorized root.
        fs.symlinkSync(path.join(outsideDir, "secret.txt"), path.join(cartDir, "filelink.txt"));
        // Final file symlink even pointing inside authorized root (O_NOFOLLOW rejects symlinks on sandbox-writable folders).
        fs.symlinkSync(path.join(cartDir, "sub", "data.txt"), path.join(cartDir, "innerlink.txt"));

        const ctx = makeContext();

        // write_artifact fromFile through intermediate symlink -> rejected.
        const r1 = JSON.parse(await writeArtifact.handler({ fromFile: path.join(cartDir, "sublink", "secret.txt"), filename: "s1.txt" }, ctx));
        assert.equal(r1.error, "PATH_OUTSIDE_WORKDIR");

        // write_artifact fromFile through final symlink -> rejected.
        const r2 = JSON.parse(await writeArtifact.handler({ fromFile: path.join(cartDir, "filelink.txt"), filename: "s2.txt" }, ctx));
        assert.equal(r2.error, "PATH_OUTSIDE_WORKDIR");

        // write_artifact fromFile through inner symlink -> rejected (no symlink following in sandbox-writable root).
        const r3 = JSON.parse(await writeArtifact.handler({ fromFile: path.join(cartDir, "innerlink.txt"), filename: "s3.txt" }, ctx));
        assert.equal(r3.error, "PATH_OUTSIDE_WORKDIR");

        // read_artifact toFile through intermediate symlink -> rejected, outside untouched!
        const w1 = JSON.parse(await readArtifact.handler(
            { sessionId: "sess-1", filename: "x.txt", toFile: path.join(cartDir, "sublink", "pwned.txt") },
            { ...ctx, toolCallId: "tc-art-w1" },
        ));
        assert.equal(w1.error, "PATH_OUTSIDE_WORKDIR");
        assert.equal(fs.existsSync(path.join(outsideDir, "pwned.txt")), false);

        // read_artifact toFile onto final symlink -> rejected, outside/secret.txt untouched!
        const w2 = JSON.parse(await readArtifact.handler(
            { sessionId: "sess-1", filename: "x.txt", toFile: path.join(cartDir, "filelink.txt") },
            { ...ctx, toolCallId: "tc-art-w2" },
        ));
        assert.equal(w2.error, "PATH_OUTSIDE_WORKDIR");
        assert.equal(fs.readFileSync(path.join(outsideDir, "secret.txt"), "utf8"), "TOP-SECRET\n");

        // Legitimate real file inside authorized root uploads & downloads cleanly.
        const okUp = JSON.parse(await writeArtifact.handler({ fromFile: path.join(cartDir, "sub", "data.txt"), filename: "data.txt" }, ctx));
        assert.equal(okUp.success, true);

        const okDown = JSON.parse(await readArtifact.handler(
            { sessionId: "sess-1", filename: "data.txt", toFile: path.join(cartDir, "newdir", "copy.txt") },
            { ...ctx, toolCallId: "tc-art-ok" },
        ));
        assert.equal(okDown.success, true);
        assert.equal(fs.readFileSync(path.join(cartDir, "newdir", "copy.txt"), "utf8"), "cart-data\n");
    });

    it("M8c: read_artifact toFile uses Unit 3 writer plan, refuses read-only/missing workspace, and journals writes for crash safety", { skip: linuxOnly }, async () => {
        const { cartDir, roDir, homeDir, readArtifact, journal, writerLeases, makeContext } = makeArtifactFixture();

        // 1. Read-only folder -> WORKSPACE_FORBIDDEN.
        const roRes = JSON.parse(await readArtifact.handler(
            { sessionId: "sess-1", filename: "a.txt", toFile: path.join(roDir, "out.txt") },
            makeContext(),
        ));
        assert.equal(roRes.error, "WORKSPACE_FORBIDDEN");
        assert.equal(fs.existsSync(path.join(roDir, "out.txt")), false);

        // 2. Missing workspace descriptor on managed session -> WORKSPACE_UNAVAILABLE (no unguarded write).
        const noWsRes = JSON.parse(await readArtifact.handler(
            { sessionId: "sess-1", filename: "a.txt", toFile: path.join(cartDir, "out.txt") },
            makeContext({ workspace: undefined }),
        ));
        assert.equal(noWsRes.error, "WORKSPACE_UNAVAILABLE");
        assert.equal(fs.existsSync(path.join(cartDir, "out.txt")), false);

        // 3. Home folder (checkoutRef: null) writes without taking a checkout lease.
        const homeRes = JSON.parse(await readArtifact.handler(
            { sessionId: "sess-1", filename: "a.txt", toFile: path.join(homeDir, "note.txt") },
            makeContext(),
        ));
        assert.equal(homeRes.success, true);
        assert.equal((await writerLeases.list()).length, 0);

        // 4. Writable checkout journals the call before writing, completes it on exit, and releases lease.
        const okRes = JSON.parse(await readArtifact.handler(
            { sessionId: "sess-1", filename: "a.txt", toFile: path.join(cartDir, "journaled.txt") },
            makeContext(),
        ));
        assert.equal(okRes.success, true);
        assert.equal((await writerLeases.list(["chk:cart-9"])).length, 0);
        const outstanding = await journal.listOutstandingCalls({ sandboxId: "box-42", lifetimeId: "life-1" });
        assert.equal(outstanding.length, 0, "completed journaled artifact write is no longer outstanding");

        // 5a. R2-B2: Missing/failing artifact download fails BEFORE reserving any lease (so nothing stays locked).
        const failingStore = {
            downloadArtifact: async () => {
                const err = new Error("Artifact not found: missing.txt");
                err.code = "PROVIDER_UNAVAILABLE";
                throw err;
            },
        };
        const failRead = createArtifactTools({ blobStore: failingStore }).find((t) => t.name === "read_artifact");
        const failRes = JSON.parse(await failRead.handler(
            { sessionId: "sess-1", filename: "missing.txt", toFile: path.join(cartDir, "partial.txt") },
            { ...makeContext(), toolCallId: "tc-art-missing" },
        ));
        assert.equal(failRes.error, "PROVIDER_UNAVAILABLE");
        assert.equal((await writerLeases.list(["chk:cart-9"])).length, 0, "download failure must reserve zero leases");
        assert.equal((await journal.listOutstandingCalls({ sandboxId: "box-42", lifetimeId: "life-1" })).length, 0);

        // 5b. A file write that failed and has ended releases the checkout. One that may still run keeps it.
        // Neither records a fabricated sandbox journal row.
        for (const [writerEndedConfirmed, statesAfter] of [[undefined, []], [false, ["active"]]]) {
            const failWriteCtx = makeContext({
                writeFile: async () => {
                    throw Object.assign(new Error("disk stream dropped mid-write"), { code: "EIO", writerEndedConfirmed });
                },
            });
            const writeFailRes = JSON.parse(await readArtifact.handler(
                { sessionId: "sess-1", filename: "a.txt", toFile: path.join(cartDir, "partial.txt") },
                { ...failWriteCtx, toolCallId: "tc-art-fail" },
            ));
            assert.equal(writeFailRes.error, "EIO");
            assert.deepEqual((await writerLeases.list(["chk:cart-9"])).map((lease) => lease.state), statesAfter);
        }
        const outstandingAfterFail = await journal.listOutstandingCalls({ sandboxId: "box-42", lifetimeId: "life-1" });
        assert.equal(outstandingAfterFail.length, 0, "worker-local artifact write never records a fabricated sandbox journal row");
    });

    it("m7: never swallows writer lease release errors on read_artifact toFile", { skip: linuxOnly }, async () => {
        const { cartDir, readArtifact, writerLeases, makeContext } = makeArtifactFixture();
        const origRelease = writerLeases.release.bind(writerLeases);
        writerLeases.release = async () => {
            throw new Error("DB_RELEASE_FAILED");
        };

        const res = JSON.parse(await readArtifact.handler(
            { sessionId: "sess-1", filename: "a.txt", toFile: path.join(cartDir, "rel-fail.txt") },
            makeContext(),
        ));
        assert.equal(res.success, undefined, "must not report success when lease release failed");
        assert.ok(res.error, "must return structured error when lease release fails");
        assert.match(String(res.message), /DB_RELEASE_FAILED/);

        writerLeases.release = origRelease;
    });

    it("M8b: write_artifact fromFile reads pinned fd even if path is swapped to symlink after open, and supports control-channel readFile/writeFile", { skip: linuxOnly }, async () => {
        const { cartDir, outsideDir, stored, makeContext } = makeArtifactFixture();
        const swapPath = path.join(cartDir, "sub", "swap.txt");
        fs.writeFileSync(swapPath, "PINNED-ORIGINAL\n", "utf8");

        // Custom store that swaps swapPath to a symlink pointing at outside/secret.txt
        // inside uploadArtifactFromFile BEFORE reading — proves uploadArtifactFromFile
        // receives the pinned /proc/self/fd/<fd>, never the swappable path!
        const raceStore = {
            uploadArtifactFromFile: async (sid, filename, filePath) => {
                fs.unlinkSync(swapPath);
                fs.symlinkSync(path.join(outsideDir, "secret.txt"), swapPath);
                const body = fs.readFileSync(filePath);
                stored.set(`${sid}/${filename}`, body);
                return { filename, sha256: "pinned", sizeBytes: body.length, contentType: "text/plain", isBinary: false };
            },
            uploadArtifact: async (sid, filename, content) => {
                const body = Buffer.isBuffer(content) ? content : Buffer.from(String(content), "utf8");
                stored.set(`${sid}/${filename}`, body);
                return { filename, sha256: "ctrl", sizeBytes: body.length, contentType: "text/plain", isBinary: false };
            },
            downloadArtifact: async (sid, filename) => {
                const body = stored.get(`${sid}/${filename}`) ?? Buffer.from("ctrl-bytes");
                return { filename, body, sha256: "ctrl", sizeBytes: body.length, contentType: "text/plain", isBinary: false };
            },
        };
        const tools = createArtifactTools({ blobStore: raceStore });
        const writeArt = tools.find((t) => t.name === "write_artifact");
        const readArt = tools.find((t) => t.name === "read_artifact");

        const upRes = JSON.parse(await writeArt.handler({ fromFile: swapPath, filename: "swap.txt" }, makeContext()));
        assert.equal(upRes.success, true);
        assert.equal(stored.get("sess-1/swap.txt").toString("utf8"), "PINNED-ORIGINAL\n", "must read pinned inode, never swapped symlink target");

        // Control-channel readFile / writeFile delegation for remote-only sandboxes.
        const remoteFiles = new Map([["work/remote.txt", Buffer.from("REMOTE-BYTES\n")]]);
        const remoteCtx = makeContext({
            readFile: async (p) => remoteFiles.get(p),
            writeFile: async (p, buf) => { remoteFiles.set(p, Buffer.from(buf)); },
        });
        const rUp = JSON.parse(await writeArt.handler({ fromFile: "work/remote.txt", filename: "remote.txt" }, remoteCtx));
        assert.equal(rUp.success, true);
        assert.equal(stored.get("sess-1/remote.txt").toString("utf8"), "REMOTE-BYTES\n");

        const rDown = JSON.parse(await readArt.handler(
            { sessionId: "sess-1", filename: "remote.txt", toFile: path.join(cartDir, "remote-out.txt") },
            { ...remoteCtx, toolCallId: "tc-remote-down" },
        ));
        assert.equal(rDown.success, true);
        assert.equal(remoteFiles.get(path.join(cartDir, "remote-out.txt")).toString("utf8"), "REMOTE-BYTES\n");
    });
});
