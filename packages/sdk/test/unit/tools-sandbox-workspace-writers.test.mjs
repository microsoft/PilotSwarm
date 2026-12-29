/**
 * Unit 3 RED/GREEN behavior tests: checkout writer coordination, canonical
 * checkoutRef deduplication and lexical ordering, background-job retention,
 * no expiry on lost connection / elapsed time, aliases to the same checkout,
 * renamed files, stale saves (WORKSPACE_FILES_CONFLICT), changed grants,
 * missing folder, and uncontrolled Worker writer exclusion.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
    WORKSPACE_FILE_ERROR_CODES,
    isToolsSandboxError,
    resolveCheckoutWriterPlan,
    withCheckoutWriterReservation,
    assertManagedCheckoutAccess,
    runCoordinatedPortalFileCall,
} from "../../dist/index.js";
import {
    InMemoryCheckoutWriterLeaseStore,
} from "../../dist/testing/index.js";

const linuxOnly = process.platform !== "linux" && "fenced saves to a managed checkout need Linux";

const WORKSPACE_MULTI = {
    workspaceRef: "wsref:box-42",
    revision: "rev-1",
    folders: [
        { name: "work", sourceRef: "folder:z-cart", checkoutRef: "checkout:z-cart", readOnly: false, required: true },
        { name: "extra-lib", sourceRef: "folder:a-lib", checkoutRef: "checkout:a-lib", readOnly: false, required: true },
        { name: "readonly-ref", sourceRef: "folder:m-ro", checkoutRef: "checkout:m-ro", readOnly: true, required: false },
        { name: "home", sourceRef: "folder:home-ana", checkoutRef: null, readOnly: false, required: false },
        { name: "shared", sourceRef: "folder:shared", checkoutRef: null, readOnly: false, required: false },
    ],
    workingDirectory: { folder: "work", relativePath: "" },
};

const WORKSPACE_ALIASED = {
    workspaceRef: "wsref:box-alias",
    revision: "rev-alias",
    folders: [
        { name: "work", sourceRef: "folder:cart-9", checkoutRef: "checkout:cart-9", readOnly: false, required: true },
        { name: "cart-alias", sourceRef: "folder:cart-9-sub", checkoutRef: "checkout:cart-9", readOnly: false, required: false },
        { name: "home", sourceRef: "folder:home-ana", checkoutRef: null, readOnly: false, required: false },
    ],
    workingDirectory: { folder: "work", relativePath: "" },
};

function holder(overrides = {}) {
    return {
        sandboxId: "box-42",
        sessionId: "sess-fix",
        lifetimeId: "life-fix-1",
        role: "agent",
        callId: "call-1",
        allocationId: "a7",
        startId: "start-1",
        ...overrides,
    };
}

describe("Unit 3: Checkout writer reservation planning and ordering", () => {
    it("reserves every writable checkout in stable lexical order for shell, background jobs, and managed write tools, ignoring null checkoutRef and readOnly folders", () => {
        for (const kind of ["shell", "background_job", "managed_write_tool"]) {
            const plan = resolveCheckoutWriterPlan(WORKSPACE_MULTI, { kind });
            assert.equal(plan.ok, true, kind);
            assert.equal(plan.needsWriter, true, kind);
            assert.deepEqual(plan.checkoutRefs, ["checkout:a-lib", "checkout:z-cart"], `${kind} must sort lexically and skip null/readOnly`);
        }
    });

    it("requires zero writer reservations for pure read-only operations", () => {
        for (const kind of ["managed_read_tool", "portal_file_read", "canvas_file_read"]) {
            const plan = resolveCheckoutWriterPlan(WORKSPACE_MULTI, { kind, folder: "work" });
            assert.equal(plan.ok, true, kind);
            assert.equal(plan.needsWriter, false, kind);
            assert.deepEqual(plan.checkoutRefs, [], kind);
        }
    });

    it("covers Git, canvas commands, portal saves, and cross-checkout moves in lexical order", () => {
        const gitDefaultPlan = resolveCheckoutWriterPlan(WORKSPACE_MULTI, { kind: "workspace_git", folder: "work" });
        assert.equal(gitDefaultPlan.ok, true);
        assert.deepEqual(gitDefaultPlan.checkoutRefs, ["checkout:a-lib", "checkout:z-cart"]);

        const gitScopedPlan = resolveCheckoutWriterPlan(WORKSPACE_MULTI, { kind: "workspace_git", folder: "work", unrestricted: false });
        assert.equal(gitScopedPlan.ok, true);
        assert.deepEqual(gitScopedPlan.checkoutRefs, ["checkout:z-cart"]);

        const canvasCmdPlan = resolveCheckoutWriterPlan(WORKSPACE_MULTI, { kind: "canvas_command", folder: "work" });
        assert.equal(canvasCmdPlan.ok, true);
        assert.deepEqual(canvasCmdPlan.checkoutRefs, ["checkout:a-lib", "checkout:z-cart"]);

        const portalSaveCart = resolveCheckoutWriterPlan(WORKSPACE_MULTI, { kind: "portal_file_write", folder: "work" });
        assert.equal(portalSaveCart.ok, true);
        assert.deepEqual(portalSaveCart.checkoutRefs, ["checkout:z-cart"]);

        // Saving inside home or shared (checkoutRef: null) needs no checkout-wide exclusion.
        const portalSaveHome = resolveCheckoutWriterPlan(WORKSPACE_MULTI, { kind: "portal_file_write", folder: "home" });
        assert.equal(portalSaveHome.ok, true);
        assert.equal(portalSaveHome.needsWriter, false);
        assert.deepEqual(portalSaveHome.checkoutRefs, []);

        // Moving across two checkouts reserves both in lexical order.
        const moveCross = resolveCheckoutWriterPlan(WORKSPACE_MULTI, {
            kind: "portal_file_move",
            folder: "work",
            toFolder: "extra-lib",
        });
        assert.equal(moveCross.ok, true);
        assert.deepEqual(moveCross.checkoutRefs, ["checkout:a-lib", "checkout:z-cart"]);
    });

    it("deduplicates aliases pointing to the same checkoutRef", () => {
        const shellPlan = resolveCheckoutWriterPlan(WORKSPACE_ALIASED, { kind: "shell" });
        assert.equal(shellPlan.ok, true);
        assert.deepEqual(shellPlan.checkoutRefs, ["checkout:cart-9"]);

        const aliasMovePlan = resolveCheckoutWriterPlan(WORKSPACE_ALIASED, {
            kind: "portal_file_move",
            folder: "work",
            toFolder: "cart-alias",
        });
        assert.equal(aliasMovePlan.ok, true);
        assert.deepEqual(aliasMovePlan.checkoutRefs, ["checkout:cart-9"]);
    });

    it("refuses writes to changed read-only grants and missing folders before reserving", () => {
        const roSave = resolveCheckoutWriterPlan(WORKSPACE_MULTI, { kind: "portal_file_write", folder: "readonly-ref" });
        assert.equal(roSave.ok, false);
        assert.equal(roSave.code, "WORKSPACE_FORBIDDEN");

        const roMoveDest = resolveCheckoutWriterPlan(WORKSPACE_MULTI, {
            kind: "portal_file_move",
            folder: "work",
            toFolder: "readonly-ref",
        });
        assert.equal(roMoveDest.ok, false);
        assert.equal(roMoveDest.code, "WORKSPACE_FORBIDDEN");

        const missing = resolveCheckoutWriterPlan(WORKSPACE_MULTI, { kind: "portal_file_write", folder: "removed-folder" });
        assert.equal(missing.ok, false);
        assert.equal(missing.code, "WORKSPACE_NOT_FOUND");
    });

    it("excludes uncontrolled Worker (null) sessions from managed checkouts", () => {
        assert.doesNotThrow(() => assertManagedCheckoutAccess({ bindingKind: "dedicated", checkoutRef: "checkout:cart-9" }));
        assert.doesNotThrow(() => assertManagedCheckoutAccess({ bindingKind: "shared", checkoutRef: "checkout:cart-9" }));
        assert.doesNotThrow(() => assertManagedCheckoutAccess({ bindingKind: "null", checkoutRef: null }));

        assert.throws(
            () => assertManagedCheckoutAccess({ bindingKind: "null", checkoutRef: "checkout:cart-9" }),
            (err) => isToolsSandboxError(err) && err.code === "WORKSPACE_FORBIDDEN",
        );
    });
});

describe("Unit 3: CheckoutWriterLeaseStore exclusivity, background jobs, aliases, and no-expiry rule", () => {
    it("blocks a second writer with WORKSPACE_BUSY across aliases and background jobs even after long elapsed time", async () => {
        let fakeNow = Date.parse("2026-12-16T08:00:00Z");
        const store = new InMemoryCheckoutWriterLeaseStore({ now: () => new Date(fakeNow).toISOString() });

        const fixHolder = holder({ sessionId: "sess-fix", callId: "call-svc", role: "agent" });
        const reviewHolder = holder({ sessionId: "sess-review", lifetimeId: "life-review-1", callId: "call-2", role: "agent" });
        const portalHolder = holder({ sessionId: "sess-review", lifetimeId: "life-review-1", callId: "op-save-1", role: "control" });

        // Fix starts a background service via work.
        const fixPlan = resolveCheckoutWriterPlan(WORKSPACE_ALIASED, { kind: "background_job" });
        const r1 = await store.reserve({ checkoutRefs: fixPlan.checkoutRefs, holder: fixHolder });
        assert.equal(r1.ok, true);

        // Foreground returns while background job continues -> transitions to job_running (NOT released!).
        const tr = await store.transition({ checkoutRefs: fixPlan.checkoutRefs, holder: fixHolder, leaseState: "job_running" });
        assert.equal(tr.updated, 1);

        // Advance time by 48 hours: expired lease is NEVER proof that the old writer stopped.
        fakeNow += 48 * 60 * 60 * 1000;

        // Portal save targeting the ALIAS folder ("cart-alias") must still get WORKSPACE_BUSY.
        const aliasSavePlan = resolveCheckoutWriterPlan(WORKSPACE_ALIASED, { kind: "portal_file_write", folder: "cart-alias" });
        const rAlias = await store.reserve({ checkoutRefs: aliasSavePlan.checkoutRefs, holder: portalHolder });
        assert.equal(rAlias.ok, false);
        assert.equal(rAlias.code, "WORKSPACE_BUSY");
        assert.equal(rAlias.conflicts.length, 1);
        assert.equal(rAlias.conflicts[0].leaseState, "job_running");

        // Review's shell gets WORKSPACE_BUSY too.
        const rReview = await store.reserve({ checkoutRefs: ["checkout:cart-9"], holder: reviewHolder });
        assert.equal(rReview.ok, false);
        assert.equal(rReview.code, "WORKSPACE_BUSY");

        // Review cannot release Fix's reservation.
        const badRelease = await store.release({ checkoutRefs: ["checkout:cart-9"], holder: reviewHolder, proof: "job_tree_exited" });
        assert.equal(badRelease.released, 0);
        assert.equal((await store.list(["checkout:cart-9"])).length, 1);

        // Fix's job tree provably exits -> now Review and Portal can acquire.
        const goodRelease = await store.release({ checkoutRefs: ["checkout:cart-9"], holder: fixHolder, proof: "job_tree_exited" });
        assert.equal(goodRelease.released, 1);

        const rAfter = await store.reserve({ checkoutRefs: ["checkout:cart-9"], holder: reviewHolder });
        assert.equal(rAfter.ok, true);
    });

    it("reserves multiple checkouts atomically (no partial lock leak on conflict)", async () => {
        const store = new InMemoryCheckoutWriterLeaseStore();
        const holderA = holder({ callId: "call-a" });
        const holderB = holder({ sessionId: "sess-b", lifetimeId: "life-b", callId: "call-b" });

        // Holder A locks checkout:z-cart only.
        assert.equal((await store.reserve({ checkoutRefs: ["checkout:z-cart"], holder: holderA })).ok, true);

        // Holder B attempts to reserve [checkout:a-lib, checkout:z-cart] -> fails with WORKSPACE_BUSY and does NOT hold checkout:a-lib.
        const resB = await store.reserve({ checkoutRefs: ["checkout:a-lib", "checkout:z-cart"], holder: holderB });
        assert.equal(resB.ok, false);
        assert.equal(resB.code, "WORKSPACE_BUSY");
        assert.deepEqual(await store.list(["checkout:a-lib"]), [], "failed multi-checkout reservation must not leave partial locks");
    });

    it("withCheckoutWriterReservation keeps the reservation while a job runs, and releases on clean exit", async () => {
        const store = new InMemoryCheckoutWriterLeaseStore();
        const h1 = holder({ callId: "call-clean" });
        const out = await withCheckoutWriterReservation({
            store,
            workspace: WORKSPACE_ALIASED,
            operation: { kind: "workspace_git", folder: "work" },
            holder: h1,
            run: async () => ({ value: "git-ok", jobTreeState: "exited" }),
        });
        assert.equal(out.value, "git-ok");
        assert.deepEqual(await store.list(["checkout:cart-9"]), []);

        // When run reports jobTreeState: "running", reservation stays held in job_running.
        const h2 = holder({ callId: "call-bg" });
        await withCheckoutWriterReservation({
            store,
            workspace: WORKSPACE_ALIASED,
            operation: { kind: "background_job" },
            holder: h2,
            run: async () => ({ value: "started", jobTreeState: "running" }),
        });
        const leases = await store.list(["checkout:cart-9"]);
        assert.equal(leases.length, 1);
        assert.equal(leases[0].leaseState, "job_running");

        // Branded ToolsSandboxError codes propagate directly without remapping.
        await assert.rejects(
            () => withCheckoutWriterReservation({
                store,
                workspace: WORKSPACE_MULTI,
                operation: { kind: "portal_file_write", folder: "readonly-ref" },
                holder: holder({ callId: "call-ro" }),
                run: async () => "never",
            }),
            (err) => isToolsSandboxError(err) && err.code === "WORKSPACE_FORBIDDEN",
        );
        await assert.rejects(
            () => withCheckoutWriterReservation({
                store,
                workspace: WORKSPACE_MULTI,
                operation: { kind: "portal_file_write", folder: "missing-folder" },
                holder: holder({ callId: "call-miss" }),
                run: async () => "never",
            }),
            (err) => isToolsSandboxError(err) && err.code === "WORKSPACE_NOT_FOUND",
        );
    });
});

describe("Unit 3: Live portal file coordination — stale saves, renamed files, busy conflicts, and pure reads", { skip: linuxOnly }, () => {
    let dir;
    let rootDir;
    let cartDir;
    let filesConfig;

    before(() => {
        dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-tsbx-portal-")));
        rootDir = path.join(dir, "a");
        cartDir = path.join(rootDir, "sandboxes", "box-42", "cart");
        fs.mkdirSync(path.join(cartDir, "src"), { recursive: true });
        fs.writeFileSync(path.join(rootDir, ".pilotswarm-export"), "ok\n");
        fs.writeFileSync(path.join(cartDir, "src", "total.txt"), "29\n");
        filesConfig = { roots: [{ name: "a", path: rootDir }], requireMarker: true };
    });

    after(() => {
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it("handles pure read without reservation, saves under reservation with ETag check, rejects stale save with WORKSPACE_FILES_CONFLICT, rejects during busy writer with WORKSPACE_BUSY, and coordinates file renames", async () => {
        const store = new InMemoryCheckoutWriterLeaseStore();
        const foldersByName = new Map([
            ["work", { base: cartDir, rootPath: rootDir }],
            ["cart-alias", { base: cartDir, rootPath: rootDir }],
        ]);

        // 1. Read total.txt -> get tag for "29\n".
        const read1 = await runCoordinatedPortalFileCall({
            store,
            workspace: WORKSPACE_ALIASED,
            holder: holder({ role: "control", callId: "read-1" }),
            filesConfig,
            resolveFolder: (name) => foldersByName.get(name) ?? null,
            call: { op: "read", folder: "work", path: "src/total.txt" },
        });
        assert.equal(Buffer.from(read1.contentBase64, "base64").toString("utf8"), "29\n");
        const tag29 = read1.etag;

        // 2. Save "31\n" with tag29 -> succeeds under reservation and releases reservation afterwards.
        const write1 = await runCoordinatedPortalFileCall({
            store,
            workspace: WORKSPACE_ALIASED,
            holder: holder({ role: "control", callId: "save-1" }),
            filesConfig,
            resolveFolder: (name) => foldersByName.get(name) ?? null,
            call: {
                op: "write",
                folder: "work",
                path: "src/total.txt",
                contentBase64: Buffer.from("31\n").toString("base64"),
                ifMatch: tag29,
            },
        });
        assert.ok(write1.etag && write1.etag !== tag29);
        assert.equal(fs.readFileSync(path.join(cartDir, "src", "total.txt"), "utf8"), "31\n");
        assert.deepEqual(await store.list(["checkout:cart-9"]), [], "reservation released after save");

        // 3. Stale save using old tag29 -> WORKSPACE_FILES_CONFLICT, file stays "31\n", reservation released.
        await assert.rejects(
            () => runCoordinatedPortalFileCall({
                store,
                workspace: WORKSPACE_ALIASED,
                holder: holder({ role: "control", callId: "save-stale" }),
                filesConfig,
                resolveFolder: (name) => foldersByName.get(name) ?? null,
                call: {
                    op: "write",
                    folder: "work",
                    path: "src/total.txt",
                    contentBase64: Buffer.from("99\n").toString("base64"),
                    ifMatch: tag29,
                },
            }),
            (err) => err?.code === WORKSPACE_FILE_ERROR_CODES.CONFLICT && err?.etag === write1.etag,
        );
        assert.equal(fs.readFileSync(path.join(cartDir, "src", "total.txt"), "utf8"), "31\n");
        assert.deepEqual(await store.list(["checkout:cart-9"]), []);

        // 4. While an agent holds the checkout, pure read succeeds while portal save via alias gets WORKSPACE_BUSY.
        const agentHolder = holder({ role: "agent", callId: "svc-1" });
        await store.reserve({ checkoutRefs: ["checkout:cart-9"], holder: agentHolder });
        try {
            const readWhileBusy = await runCoordinatedPortalFileCall({
                store,
                workspace: WORKSPACE_ALIASED,
                holder: holder({ role: "control", callId: "read-busy" }),
                filesConfig,
                resolveFolder: (name) => foldersByName.get(name) ?? null,
                call: { op: "read", folder: "cart-alias", path: "src/total.txt" },
            });
            assert.equal(Buffer.from(readWhileBusy.contentBase64, "base64").toString("utf8"), "31\n");

            await assert.rejects(
                () => runCoordinatedPortalFileCall({
                    store,
                    workspace: WORKSPACE_ALIASED,
                    holder: holder({ role: "control", callId: "save-busy" }),
                    filesConfig,
                    resolveFolder: (name) => foldersByName.get(name) ?? null,
                    call: {
                        op: "write",
                        folder: "cart-alias",
                        path: "src/total.txt",
                        contentBase64: Buffer.from("44\n").toString("base64"),
                        ifMatch: write1.etag,
                    },
                }),
                (err) => isToolsSandboxError(err)
                    && err.code === "WORKSPACE_BUSY"
                    && Array.isArray(err.details?.conflicts)
                    && err.details.conflicts.length === 1,
            );
            assert.equal(fs.readFileSync(path.join(cartDir, "src", "total.txt"), "utf8"), "31\n");
        } finally {
            await store.release({ checkoutRefs: ["checkout:cart-9"], holder: agentHolder, proof: "job_tree_exited" });
        }

        // 5. Rename (move) src/total.txt -> src/grand-total.txt under reservation, then verify stale save to old name fails.
        await runCoordinatedPortalFileCall({
            store,
            workspace: WORKSPACE_ALIASED,
            holder: holder({ role: "control", callId: "move-1" }),
            filesConfig,
            resolveFolder: (name) => foldersByName.get(name) ?? null,
            call: { op: "move", folder: "work", path: "src/total.txt", toFolder: "work", toPath: "src/grand-total.txt" },
        });
        assert.equal(fs.existsSync(path.join(cartDir, "src", "total.txt")), false);
        assert.equal(fs.readFileSync(path.join(cartDir, "src", "grand-total.txt"), "utf8"), "31\n");

        // Stale save to the renamed-away path with an existing-file ifMatch tag fails cleanly (never resurrects silently).
        await assert.rejects(
            () => runCoordinatedPortalFileCall({
                store,
                workspace: WORKSPACE_ALIASED,
                holder: holder({ role: "control", callId: "save-after-rename" }),
                filesConfig,
                resolveFolder: (name) => foldersByName.get(name) ?? null,
                call: {
                    op: "write",
                    folder: "work",
                    path: "src/total.txt",
                    contentBase64: Buffer.from("55\n").toString("base64"),
                    ifMatch: write1.etag,
                },
            }),
            (err) => err?.code === WORKSPACE_FILE_ERROR_CODES.CONFLICT || err?.code === WORKSPACE_FILE_ERROR_CODES.NOT_FOUND,
        );
        assert.equal(fs.existsSync(path.join(cartDir, "src", "total.txt")), false);
    });
});
