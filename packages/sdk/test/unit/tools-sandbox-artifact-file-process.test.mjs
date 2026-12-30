/** `read_artifact` with `toFile` into a folder of a sandbox: a slow one never replaces a newer file, and never holds the Worker. */
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createArtifactTools } from "../../dist/artifact-tools.js";
import { InMemoryToolsSandboxWriterLeaseStore } from "../../dist/testing/index.js";

const linux = { skip: process.platform !== "linux" && "managed file writes need Linux" };

/** `during` runs while the artifact is downloaded, and `atLook` when the write asks for its lock, right before the change. */
function reader(t, { during = () => {}, atLook = () => {} }) {
    const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-artifact-process-")));
    t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
    const leases = new InMemoryToolsSandboxWriterLeaseStore();
    const tool = createArtifactTools({ blobStore: { async downloadArtifact() {
        await during();
        return { filename: "out.txt", contentType: "text/plain", sizeBytes: 5, body: Buffer.from("agent") };
    } } }).find(({ name }) => name === "read_artifact");
    const file = path.join(folder, "sub", "out.txt");
    const read = async () => JSON.parse(await tool.handler({ sessionId: "one", filename: "out.txt", toFile: file }, { durableSessionId: "one", toolCallId: "one-1", toolsSandboxArtifacts: {
        bindingKind: "dedicated",
        folderRoots: { work: folder },
        workspace: { revision: "r1", workingFolder: "work", folders: [{ name: "work", mountPath: "/work", access: "read_write", checkoutRef: "chk:one", kind: "working_folder" }] },
        writerLeases: { reserve: (req) => leases.reserve(req), release: (req) => leases.release(req), transition: async (req) => { await atLook(); return await leases.transition(req); } },
        holder: { sandboxId: "box", sessionId: "one", lifetimeId: "life", role: "control", ownerId: "worker", leaseEpoch: 1 },
    } }));
    const save = (text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(`${file}.new`, text); fs.renameSync(`${file}.new`, file); };
    return { read, save, file, locks: async () => (await leases.list()).length, files: () => fs.readdirSync(path.dirname(file)) };
}

/** The process that writes the file. It is a child of this one. */
const writer = () => fs.readdirSync("/proc").filter((pid) => /^\d+$/.test(pid)).find((pid) => {
    try { return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("managedFileWriteProcess") && fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ")[1] === String(process.pid); } catch { return false; }
});

test("a file that a person saved while the artifact was downloaded stays, whether it was there before or not", linux, async (t) => {
    for (const before of [null, "old"]) {
        const world = reader(t, { during: () => world.save("newer") });
        if (before) world.save(before);
        const answer = await world.read();
        assert.equal(answer.error, "WORKSPACE_FILES_CONFLICT", JSON.stringify(answer));
        assert.match(answer.message, /was changed while this request ran/);
        assert.deepEqual([fs.readFileSync(world.file, "utf8"), world.files(), await world.locks()], ["newer", ["out.txt"], 0]);
    }
});

test("a file that somebody changes while the write asks for its lock stays, whether it was there before or not", linux, async (t) => {
    for (const before of [null, "old"]) {
        const world = reader(t, { atLook: () => world.save("newer") });
        if (before) world.save(before);
        const answer = await world.read();
        assert.equal(answer.error, "WORKSPACE_FILES_CONFLICT", JSON.stringify(answer));
        assert.deepEqual([fs.readFileSync(world.file, "utf8"), world.files(), await world.locks()], ["newer", ["out.txt"], 0]);
    }
});

test("a file that nobody changed is written, also a second time", linux, async (t) => {
    const world = reader(t, {});
    for (let i = 0; i < 2; i += 1) assert.equal((await world.read()).success, true);
    assert.deepEqual([fs.readFileSync(world.file, "utf8"), world.files(), await world.locks()], ["agent", ["out.txt"], 0]);
});

test("a write that hangs ends after 30 seconds: its process is killed, the Worker goes on, and the agent reads that the file may still be written", linux, async (t) => {
    let looked = false;
    const world = reader(t, { atLook: () => {
        if (looked) return;
        looked = true;
        process.kill(Number(writer()), "SIGSTOP");
        setImmediate(() => t.mock.timers.tick(30_000));
    } });
    world.save("old");
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const answer = await world.read();
    assert.equal(answer.error, "WORKSPACE_FILES_TIMEOUT");
    assert.match(answer.message, /within 30 s\. The file may still be written/);
    assert.deepEqual([writer(), fs.readFileSync(world.file, "utf8"), await world.locks()], [undefined, "old", 0]);
});

test("a process that stood still for more than 30 seconds after its look at the lock changes nothing", linux, async (t) => {
    const world = reader(t, {});
    world.save("newer");
    const root = path.dirname(world.file);
    const run = (step) => JSON.parse(spawnSync(process.execPath, ["-e", `let now = 0; performance.now = () => (now += ${step}); import(${JSON.stringify(new URL("../../dist/managed-file-write.js", import.meta.url).href)}).then((m) => m.managedFileWriteProcess())`], {
        input: [{ op: "write", match: { rootPath: root, mountRoot: null, folderName: "work", logicalPath: world.file, parts: ["out.txt"] }, contentBase64: Buffer.from("agent").toString("base64"), commitFence: true }, { allow: true }].map((line) => `${JSON.stringify(line)}\n`).join(""),
    }).stdout.toString().trim().split("\n").at(-1));
    assert.equal(run(31_000).commitFenceRejected, true);
    assert.deepEqual([fs.readFileSync(world.file, "utf8"), world.files()], ["newer", ["out.txt"]]);
    assert.equal(run(1_000).error, undefined);
    assert.equal(fs.readFileSync(world.file, "utf8"), "agent");
});

test("a file that cannot be read at the start is not written: nobody could say later if it changed", linux, async (t) => {
    let downloads = 0;
    const world = reader(t, { during: () => { downloads += 1; fs.unlinkSync(folder); world.save("newer"); } });
    // The folder comes back during the download, and a person saves.
    const folder = path.dirname(world.file);
    fs.symlinkSync("sub", folder);
    const answer = await world.read();
    assert.match(answer.message, /could not be read, so nothing was written/);
    assert.equal(downloads, 0);
});
