/** The lock of a write outside every pod when the database fails: it goes with its write, or by its age. */
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createToolsSandboxControlChannel, ToolsSandboxError, ToolsSandboxProviderRegistry, withCheckoutWriterReservation } from "../../dist/index.js";
import { createArtifactTools } from "../../dist/artifact-tools.js";
import { derivePortalControlCallId } from "../../dist/tools-sandbox-control.js";
import { assertOwnLock } from "../../dist/tools-sandbox-workspace.js";
import { InMemoryCheckoutWriterLeaseStore, InMemoryManagedToolCallJournalStore, InMemoryToolsSandboxAuthorityStore, InMemoryToolsSandboxWriterLeaseStore } from "../../dist/testing/index.js";

const turn = () => new Promise((resolve) => setImmediate(resolve));

/** `read_artifact` into a sandbox checkout, with a full disk. `writerLeases` stands for the database. */
async function failedArtifactWrite(t, { sessionId, writerLeases }) {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "ps-lease-settlement-"));
    t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
    const readTool = createArtifactTools({
        blobStore: {
            async downloadArtifact() {
                return { filename: "out.txt", contentType: "text/plain", sizeBytes: 5, body: Buffer.from("hello") };
            },
        },
    }).find((tool) => tool.name === "read_artifact");
    return readTool.handler(
        { sessionId, filename: "out.txt", toFile: path.join(folder, "out.txt") },
        {
            durableSessionId: sessionId,
            toolCallId: `${sessionId}-1`,
            toolsSandboxArtifacts: {
                bindingKind: "dedicated",
                folderRoots: { work: folder },
                workspace: {
                    revision: "r1",
                    workingFolder: "work",
                    folders: [{ name: "work", mountPath: "/work", access: "read_write", checkoutRef: `chk:${sessionId}`, kind: "working_folder" }],
                },
                writerLeases,
                holder: { sandboxId: "box", sessionId, lifetimeId: "life", role: "control", ownerId: "worker", leaseEpoch: 1 },
                async writeFile() {
                    throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
                },
            },
        },
    );
}

const linuxOnly = process.platform !== "linux" && "managed file writes need Linux";

test("a failed artifact write reports its own error, also when the database does not take its lock back", { skip: linuxOnly }, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const leases = new InMemoryToolsSandboxWriterLeaseStore();
    const state = async () => (await leases.list()).map((lease) => lease.state);
    let tries = 0;
    let result;
    const write = failedArtifactWrite(t, {
        sessionId: "settle",
        writerLeases: {
            reserve: (req) => leases.reserve(req),
            transition: (req) => leases.transition(req),
            list: (filter) => leases.list(filter),
            async release(req) {
                if (++tries <= 3) throw new Error("connection ended");
                return leases.release(req);
            },
        },
    }).then((text) => { result = text; });
    // The write itself tries three times, with a short wait before the second and the third time.
    for (let round = 0; result === undefined && round < 1_000; round += 1) {
        await turn();
        if (tries > 0) t.mock.timers.tick(50);
    }
    await write;
    assert.match(result, /no space left on device/);
    assert.deepEqual([tries, await state()], [3, ["active"]]);

    // Nothing goes on in the process. The lock ends by its age (tools-sandbox-ended-sessions-pg.test.js).
    t.mock.timers.tick(60_000);
    await turn();
    assert.deepEqual([tries, await state()], [3, ["active"]]);
});

/** A portal with one session, two checkouts (`a` and `b`) and a lease store that the test can break. */
function portal(t, sessionId, breakLeases = () => ({})) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ps-lease-portal-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.writeFileSync(path.join(root, ".pilotswarm-export"), "ok\n");
    for (const name of ["a", "b"]) fs.mkdirSync(path.join(root, name));
    const authority = new InMemoryToolsSandboxAuthorityStore();
    authority.registerDedicatedSandbox({
        sandboxId: `box-${sessionId}`,
        ownerId: "entra:alice",
        providerId: "fake",
        profileId: "profile",
        profileRevision: "r1",
        workspaceRef: `ws:${sessionId}`,
        workspaceRevision: "r1",
    });
    authority.bindSession({ sessionId, lifetimeId: "life", kind: "dedicated", sandboxId: `box-${sessionId}` });
    const leases = new InMemoryToolsSandboxWriterLeaseStore();
    const channel = createToolsSandboxControlChannel({
        providers: new ToolsSandboxProviderRegistry().asReadOnlyView(),
        authority,
        journal: new InMemoryManagedToolCallJournalStore(),
        writerLeases: {
            reserve: (req) => leases.reserve(req),
            transition: (req) => leases.transition(req),
            release: (req) => leases.release(req),
            list: (filter) => leases.list(filter),
            ...breakLeases(leases),
        },
        ownerId: `portal-${sessionId}`,
    });
    const call = (op, request, toFolderName, operationId, more) => channel.runPortalFileCall({
        ...more,
        sessionId,
        ...(operationId ? { operationId } : {}),
        surface: "portal",
        workspace: {
            revision: "r1",
            workingFolder: "a",
            folders: ["a", "b"].map((name) => ({
                name,
                mountPath: `/${name}`,
                access: "read_write",
                checkoutRef: `chk:${sessionId}:${name}`,
                kind: name === "a" ? "working_folder" : "extra_folder",
            })),
        },
        filesConfig: { roots: [{ name: "work", path: root }], requireMarker: true },
        op,
        folderName: "a",
        ...(toFolderName ? { toFolderName } : {}),
        request: { op, base: path.join(root, "a"), rootPath: root, ...request },
    });
    return {
        save: (name, operationId, more) => call("write", { path: name, contentBase64: Buffer.from("x").toString("base64") }, undefined, operationId, more),
        saved: (name) => fs.existsSync(path.join(root, "a", name)),
        replace: (name, ifMatch, more) => call("write", { path: name, ifMatch, contentBase64: Buffer.from("person").toString("base64") }, undefined, undefined, more),
        file: (folder, name) => path.join(root, folder, name),
        makeFolder: (name, more) => call("mkdir", { path: name }, undefined, undefined, more),
        moveToB: (name, more) => call("move", { path: name, toPath: name, toBase: path.join(root, "b"), toRootPath: root }, "b", undefined, more),
        deleteFolder: (name, more) => call("delete", { path: name, recursive: true }, undefined, undefined, more),
        files: (name) => fs.readdirSync(path.join(root, name)),
        locks: async () => (await leases.list()).map((lease) => [lease.checkoutRef, lease.state, lease.holder.callId]),
    };
}

test("a finished move releases its own lock and keeps the one that another writer has taken over", { skip: linuxOnly }, async (t) => {
    let observe = false;
    const session = portal(t, "move", (leases) => ({
        async release(req) {
            if (observe) {
                observe = false;
                assert.deepEqual((await leases.list()).map((lease) => lease.checkoutRef), ["chk:move:a", "chk:move:b"]);
                const [{ holder }] = await leases.list(["chk:move:b"]);
                await leases.release({ checkoutRefs: ["chk:move:b"], holder, proof: "call_exited" });
                await leases.reserve({ checkoutRefs: ["chk:move:b"], holder: { ...holder, sessionId: "other", callId: "another-save" } });
            }
            return leases.release(req);
        },
    }));
    await session.save("file.txt");
    observe = true;
    await session.moveToB("file.txt");
    assert.deepEqual(await session.locks(), [["chk:move:b", "active", "another-save"]]);
});

test("a reservation that was refused releases nothing", { skip: linuxOnly }, async (t) => {
    const released = [];
    const session = portal(t, "refused", (leases) => ({
        async reserve() {
            throw new ToolsSandboxError({ code: "SANDBOX_DETACHED", retryable: false, message: "gone" });
        },
        release: async (req) => { released.push(req); return leases.release(req); },
    }));
    await assert.rejects(session.save("one.txt"), /gone/);
    assert.deepEqual(released, []);
});

test("the look before a change: an answer after more than 10 seconds does not count, and a lock that is over says so", async (t) => {
    let now = 0;
    t.mock.method(performance, "now", () => now);
    const look = (updated, seconds) => assertOwnLock(async () => { now += seconds * 1_000; return { updated }; }, ["chk:a", "chk:b"]).then(() => "write", (error) => [error.code, error.retryable, error.message]);
    const tooLong = ["WORKSPACE_BUSY", true, "The file was not written: the save took too long. Try again."];
    assert.equal(await look(2, 10), "write");
    assert.deepEqual(await look(2, 10.1), tooLong);
    assert.deepEqual(await look(1, 0), tooLong, "a move needs both locks");
});

test("a save has an ID of its own, also when a Git command had the same operation ID", { skip: linuxOnly }, async (t) => {
    const ids = [];
    const session = portal(t, "same-id", (leases) => ({ reserve: (req) => { ids.push(req.holder.callId); return leases.reserve(req); } }));
    await session.save("one.txt", "edit-7");
    assert.deepEqual(ids, [derivePortalControlCallId("edit-7").replace("ctrl:", "save:")]);
});

test("a write outside the pod renews its lock every 10 seconds while it runs, also when its process does not end, and one failure costs nothing", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const store = new InMemoryCheckoutWriterLeaseStore();
    const renew = store.transition.bind(store);
    const renewed = [];
    let away = false;
    store.transition = async (req) => {
        if (away) { away = false; renewed.push("failed"); throw new Error("The database is away."); }
        const { updated } = await renew(req);
        renewed.push(updated);
        return { updated };
    };
    let end, killed;
    const waitForChildExit = new Promise((resolve) => { end = resolve; });
    const timeout = Object.assign(new Error("the folder did not answer within 30 s"), { code: "WORKSPACE_FILES_TIMEOUT", writerEndedConfirmed: false, waitForChildExit });
    const save = withCheckoutWriterReservation({
        store,
        workspace: { revision: "r1", workingFolder: "work", folders: [{ name: "work", mountPath: "/work", access: "read_write", checkoutRef: "chk:hang", kind: "working_folder" }] },
        operation: { kind: "portal_file_write", folder: "work" },
        holder: { sandboxId: "box", sessionId: "hang", lifetimeId: "life", role: "control", callId: "save" },
        localFileOp: true,
        run: async () => await new Promise((_, reject) => { killed = () => reject(timeout); }),
    });
    await turn();
    t.mock.timers.tick(20_000);
    await turn();
    away = true;
    t.mock.timers.tick(10_000);
    killed();
    await assert.rejects(save, timeout);
    t.mock.timers.tick(20_000);
    await turn();
    assert.deepEqual([renewed, (await store.list()).length], [[1, 1, "failed", 1, 1], 1]);
    end();
    await turn();
    t.mock.timers.tick(60_000);
    await turn();
    assert.deepEqual([renewed.length, await store.list()], [5, []]);
});

test("the agent hears about a save before the file changes and after it, also when the request ended before the save", { skip: linuxOnly }, async (t) => {
    const session = portal(t, "tell", () => ({}));
    const told = [];
    let goOn;
    const wait = new Promise((resolve) => { goOn = resolve; });
    let ended;
    const end = new Promise((resolve) => { ended = resolve; });
    const recordChange = async (id, result) => {
        told.push([id, session.saved("slow.txt"), result?.created]);
        if (result) return ended();
        request.abort();
        await wait;
    };
    const request = new AbortController();
    await assert.rejects(session.save("slow.txt", undefined, { recordChange, signal: request.signal }), { code: "CALL_OUTCOME_UNKNOWN" });
    const id = told[0]?.[0];
    assert.deepEqual(told, [[id, false, undefined]]);
    goOn();
    await end;
    assert.deepEqual(told, [[id, false, undefined], [id, true, true]]);
});

test("a save changes nothing when the database does not take the record for the agent", { skip: linuxOnly }, async (t) => {
    const session = portal(t, "untold", () => ({}));
    await assert.rejects(session.save("one.txt", undefined, { recordChange: async () => { throw new Error("away"); } }),
        { code: "WORKSPACE_BUSY", message: "The file was not written: the database did not answer (away)." });
    assert.deepEqual([session.saved("one.txt"), await session.locks()], [false, []]);
    // The record after the change is not needed: the one from before says enough.
    await session.save("one.txt", undefined, { recordChange: async (_, result) => { if (result) throw new Error("away"); } });
    assert.equal(session.saved("one.txt"), true);
});

test("a save that was refused changed nothing, and takes its record back", { skip: linuxOnly }, async (t) => {
    const session = portal(t, "refusal", () => ({}));
    await session.makeFolder("one");
    const told = [];
    const recordChange = async (id, end) => { told.push([id, end]); };
    await assert.rejects(session.makeFolder("one", { recordChange }), { code: "WORKSPACE_FILES_EXISTS" });
    assert.deepEqual(told, [[told[0][0], undefined], [told[0][0], "unchanged"]]);
});

test("a file that an agent changes while the save waits for the database stays, and the agent hears of no save", { skip: linuxOnly }, async (t) => {
    const session = portal(t, "newer", () => ({}));
    const version = `sha256:${crypto.createHash("sha256").update("old").digest("hex")}`;
    const change = (file) => { fs.writeFileSync(`${file}.agent`, "agent"); fs.renameSync(`${file}.agent`, file); };
    for (const [what, old, run, code, folder = "a"] of [
        ["changed", "old", (more) => session.replace("one.txt", version, more), "WORKSPACE_FILES_CONFLICT"],
        ["deleted", "old", (more) => session.replace("one.txt", version, more), "WORKSPACE_FILES_CONFLICT"],
        ["new", null, (more) => session.replace("one.txt", null, more), "WORKSPACE_FILES_EXISTS"],
        ["moved", "old", (more) => session.moveToB("one.txt", more), "WORKSPACE_FILES_EXISTS", "b"],
    ]) {
        const file = session.file(folder, "one.txt");
        for (const at of ["a", "b"]) fs.rmSync(session.file(at, "one.txt"), { force: true });
        if (old) fs.writeFileSync(session.file("a", "one.txt"), old);
        const told = [];
        // The process of the save has looked at the file, and waits for the record.
        const recordChange = async (_id, end) => { if (told.push(end) === 1) what === "deleted" ? fs.unlinkSync(file) : change(file); };
        await assert.rejects(run({ recordChange }), { code }, what);
        assert.deepEqual(told, [undefined, "unchanged"], what);
        assert.equal(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null, what === "deleted" ? null : "agent", what);
        assert.deepEqual([...session.files("a"), ...session.files("b")].filter((name) => name !== "one.txt"), [], what);
        if (what === "moved") assert.equal(fs.readFileSync(session.file("a", "one.txt"), "utf8"), "old");
    }
});

test("a move or a delete that stopped in the middle is no refusal: the agent keeps the record from before it", { skip: linuxOnly }, async (t) => {
    let looked = () => {};
    const session = portal(t, "half", (leases) => ({ async transition(req) { looked(); return await leases.transition(req); } }));
    await session.makeFolder("dir");
    for (const name of ["keep.txt", "dir/1.txt", "dir/keep.txt"]) await session.save(name);
    // The file process on a machine where the two folders are on two disks, and nobody may remove "keep.txt".
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), "ps-two-disks-"));
    t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
    fs.writeFileSync(path.join(bin, "disks.cjs"), `const fs = require("fs"); const { renameSync, unlinkSync } = fs;
        const refuse = (code) => { throw Object.assign(new Error(code), { code }); };
        fs.renameSync = (from, to) => (String(from).includes(".ps-") ? renameSync(from, to) : refuse("EXDEV"));
        fs.unlinkSync = (file) => (String(file).endsWith("/keep.txt") ? refuse("EACCES") : unlinkSync(file));`);
    const node = process.execPath;
    fs.writeFileSync(path.join(bin, "node"), `#!/bin/sh\nexec "${node}" --require "${bin}/disks.cjs" "$@"\n`, { mode: 0o755 });
    process.execPath = path.join(bin, "node");
    t.after(() => { process.execPath = node; });
    // The agent changes the file, or takes its new name, after the copy.
    await session.save("two.txt");
    for (const [folder, code] of [["a", "WORKSPACE_FILES_CONFLICT"], ["b", "WORKSPACE_FILES_EXISTS"]]) {
        const told = [];
        looked = () => { if (session.files("b").some((name) => name.includes(".ps-move-"))) fs.writeFileSync(session.file(folder, "two.txt"), "agent"); };
        await assert.rejects(session.moveToB("two.txt", { recordChange: async (_id, end) => { told.push(end); } }), { code });
        assert.deepEqual([told, session.files("b"), fs.readFileSync(session.file(folder, "two.txt"), "utf8")], [[undefined, "unchanged"], folder === "b" ? ["two.txt"] : [], "agent"]);
        looked = () => {};
    }
    for (const folder of ["a", "b"]) fs.rmSync(session.file(folder, "two.txt"), { force: true });
    for (const change of ["moveToB", "deleteFolder"]) {
        const told = [];
        await assert.rejects(session[change](change === "moveToB" ? "keep.txt" : "dir", { recordChange: async (_id, end) => { told.push(end); } }), { code: "WORKSPACE_FILES_READ_ONLY" });
        assert.deepEqual(told, [undefined], change);
    }
    assert.deepEqual([session.files("b"), session.files("a/dir")], [["keep.txt"], ["keep.txt"]]);
});
