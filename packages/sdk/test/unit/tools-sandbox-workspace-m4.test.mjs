/**
 * Audit finding M-4 (tsbx.find.m5-late-retain-leaks-hold) RED/GREEN tests:
 * POST /v1/sandboxes/release with reconcile:true arriving BEFORE an in-flight
 * POST /v1/sandboxes/retain must tombstone the sandbox id in closedSandboxes
 * and persist it, so any late retain is refused with 409 WORKSPACE_MISMATCH
 * and creates no untracked checkout hold (both host reconcile and worker
 * reservationKey reconcile paths), while normal retain-then-release order
 * continues to work.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
    describeWorkspaceForSandbox,
    releaseWorkspaceForSandbox,
    retainWorkspaceForSandbox,
} from "../../dist/index.js";
import { createRepoService, MARKER_FILE } from "../../examples/repo-workspaces/repo-service.mjs";
import { createRepoWorkspaceProvider } from "../../examples/repo-workspaces/provider.mjs";
import { createGitFixture, git } from "../helpers/git-fixture.mjs";

const linuxOnly = process.platform !== "linux" && "sandbox repo checkouts need Linux-only Git safety checks";

const OWNER_ANA = { provider: "idp", subject: "user-ana", email: "ana@example.invalid", displayName: "Ana" };
const OWNER_BOB = { provider: "idp", subject: "user-bob", email: "bob@example.invalid", displayName: "Bob" };
const HOST_TOKEN = "m4-privileged-host-token";
const MINT_TOKEN = "m4-worker-mint-only-token";

describe("Audit M-4 (WorkspaceReleaseSandbox): early reconcile tombstones closedSandboxes against late retain", () => {
    let fixture;
    let baseDir;
    let repoRoot;
    let stateFile;
    let service;
    let serviceUrl;
    let hostProvider;
    let workerProvider;

    async function startService() {
        service = createRepoService({
            root: repoRoot,
            rootName: "a",
            stateFile,
            hostToken: HOST_TOKEN,
            refMintToken: MINT_TOKEN,
            repos: { cart: { remote: fixture.remote } },
            runGit: (args) => git(args),
            log: () => {},
        });
        await service.prepare();
        serviceUrl = await service.listen(0);
        hostProvider = createRepoWorkspaceProvider({
            roots: [{ name: "a", path: repoRoot }],
            serviceUrls: { a: serviceUrl },
            hostToken: HOST_TOKEN,
        });
        workerProvider = createRepoWorkspaceProvider({
            roots: [{ name: "a", path: repoRoot }],
            serviceUrls: { a: serviceUrl },
            mintToken: MINT_TOKEN,
        });
    }

    before(async () => {
        fixture = await createGitFixture();
        baseDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-tsbx-m4-")));
        repoRoot = path.join(baseDir, "a");
        stateFile = path.join(baseDir, "state.json");
        fs.mkdirSync(repoRoot, { recursive: true });
        fs.writeFileSync(path.join(repoRoot, MARKER_FILE), "ok\n");
        await startService();
    });

    after(async () => {
        await service?.close();
        await fixture?.cleanup();
        fs.rmSync(baseDir, { recursive: true, force: true });
    });

    it("M-4 (host reconcile): release with reconcile before retain closes the sandbox id and refuses late retain with WORKSPACE_MISMATCH across restart", async () => {
        const ac = new AbortController();
        const sandboxId = "box-m4-host-race";

        // 1. Reconcile release arrives BEFORE retain has created any record.
        const rel = await releaseWorkspaceForSandbox(hostProvider, {
            sandboxId,
            owner: OWNER_ANA,
            workspaceRef: null,
            reconcile: true,
            signal: ac.signal,
        }, { computeReleaseConfirmed: true });
        assert.equal(rel.ok, true, JSON.stringify(rel));

        // 2. Durable closed tombstone must be recorded immediately.
        const closedEntry = service.state().closedSandboxes[sandboxId];
        assert.ok(closedEntry, "early reconcile release must record sandboxId in closedSandboxes");
        assert.equal(closedEntry.sandboxId, sandboxId);
        assert.equal(closedEntry.owner?.subject, OWNER_ANA.subject);
        assert.equal(closedEntry.workspaceRef, null);
        assert.ok(typeof closedEntry.closedAt === "string" && closedEntry.closedAt.length > 0);

        // 3. Delayed in-flight retain arrives -> MUST be refused with 409 WORKSPACE_MISMATCH and create NO hold.
        const lateRetain = await retainWorkspaceForSandbox(workerProvider, {
            sandboxId,
            owner: OWNER_ANA,
            profileId: "p17",
            profileRevision: "r1",
            workspace: { schema: 1, root: "a", folder: "cart" },
            defaults: null,
            signal: ac.signal,
        });
        assert.equal(lateRetain.ok, false, "late retain after early reconcile release must be refused");
        assert.equal(lateRetain.code, "WORKSPACE_MISMATCH");

        const rawLate = await fetch(new URL("/v1/sandboxes/retain", serviceUrl), {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${MINT_TOKEN}` },
            body: JSON.stringify({ sandboxId, owner: OWNER_ANA, repo: "cart" }),
        });
        assert.equal(rawLate.status, 409);
        const rawLateBody = await rawLate.json();
        assert.equal(rawLateBody.error?.code, "WORKSPACE_MISMATCH");

        assert.equal(service.state().sandboxes[sandboxId], undefined, "no sandbox hold may exist after refused late retain");
        assert.equal(fs.existsSync(path.join(repoRoot, "sandboxes", sandboxId)), false, "no checkout directory may exist on disk");

        // 4. Repeat reconcile by same owner stays idempotent; another owner is refused with WORKSPACE_FORBIDDEN.
        const relAgain = await releaseWorkspaceForSandbox(hostProvider, {
            sandboxId,
            owner: OWNER_ANA,
            workspaceRef: null,
            reconcile: true,
            signal: ac.signal,
        }, { computeReleaseConfirmed: true });
        assert.equal(relAgain.ok, true);

        const wrongOwnerRel = await releaseWorkspaceForSandbox(hostProvider, {
            sandboxId,
            owner: OWNER_BOB,
            workspaceRef: null,
            reconcile: true,
            signal: ac.signal,
        }, { computeReleaseConfirmed: true });
        assert.equal(wrongOwnerRel.ok, false);
        assert.equal(wrongOwnerRel.code, "WORKSPACE_FORBIDDEN");

        // 5. Restart repo-service from stateFile -> tombstone persists and still refuses late retain.
        await service.close();
        await startService();

        const lateAfterRestart = await retainWorkspaceForSandbox(workerProvider, {
            sandboxId,
            owner: OWNER_ANA,
            profileId: "p17",
            profileRevision: "r1",
            workspace: { schema: 1, root: "a", folder: "cart" },
            defaults: null,
            signal: ac.signal,
        });
        assert.equal(lateAfterRestart.ok, false);
        assert.equal(lateAfterRestart.code, "WORKSPACE_MISMATCH");
        assert.equal(service.state().sandboxes[sandboxId], undefined);
        assert.equal(fs.existsSync(path.join(repoRoot, "sandboxes", sandboxId)), false);
    });

    it("M-4 (reservationKey reconcile): worker reconcile with reservationKey before retain closes the sandbox id and refuses late retain with WORKSPACE_MISMATCH", async () => {
        const ac = new AbortController();
        const sandboxId = "box-m4-resv-race";
        const reservationKey = "resv-m4-early-reconcile-01";

        // 1. Worker (mintToken only, no hostToken) reconciles with reservationKey BEFORE retain arrives.
        const rel = await releaseWorkspaceForSandbox(workerProvider, {
            sandboxId,
            owner: OWNER_ANA,
            workspaceRef: null,
            reconcile: true,
            reservationKey,
            signal: ac.signal,
        }, { computeReleaseConfirmed: true });
        assert.equal(rel.ok, true, JSON.stringify(rel));

        // 2. Closed tombstone is persisted without storing raw reservationKey on disk.
        assert.ok(service.state().closedSandboxes[sandboxId], "early reservationKey reconcile must record closedSandboxes entry");
        const rawState = fs.readFileSync(stateFile, "utf8");
        assert.equal(rawState.includes(reservationKey), false, "raw reservationKey must never be persisted in stateFile");

        // 3. Late retain carrying the same reservationKey is refused with 409 WORKSPACE_MISMATCH and creates NO hold.
        const lateRetain = await retainWorkspaceForSandbox(workerProvider, {
            sandboxId,
            owner: OWNER_ANA,
            profileId: "p17",
            profileRevision: "r1",
            workspace: { schema: 1, root: "a", folder: "cart" },
            defaults: null,
            reservationKey,
            signal: ac.signal,
        });
        assert.equal(lateRetain.ok, false, "late retain with reservationKey after early reconcile must be refused");
        assert.equal(lateRetain.code, "WORKSPACE_MISMATCH");

        assert.equal(service.state().sandboxes[sandboxId], undefined, "no sandbox hold may exist after refused late retain");
        assert.equal(fs.existsSync(path.join(repoRoot, "sandboxes", sandboxId)), false, "no checkout folder may exist on disk");
    });

    it("M-4 (normal order): retain then release and preparing retain then reservationKey reconcile still work", { skip: linuxOnly }, async () => {
        const ac = new AbortController();

        // A. Normal retain -> describe -> release -> re-retain refused.
        const normalId = "box-m4-normal-order";
        const ret = await retainWorkspaceForSandbox(workerProvider, {
            sandboxId: normalId,
            owner: OWNER_ANA,
            profileId: "p17",
            profileRevision: "r1",
            workspace: { schema: 1, root: "a", folder: "cart" },
            defaults: null,
            reservationKey: "resv-m4-normal-01",
            signal: ac.signal,
        });
        assert.equal(ret.ok, true, JSON.stringify(ret));
        assert.ok(service.state().sandboxes[normalId]);
        assert.equal(fs.existsSync(path.join(repoRoot, "sandboxes", normalId, "cart")), true);

        const desc = await describeWorkspaceForSandbox(workerProvider, {
            owner: OWNER_ANA,
            profileId: "p17",
            profileRevision: "r1",
            target: { lifetime: "shared", sandboxId: normalId, workspaceRef: ret.workspaceRef },
            signal: ac.signal,
        });
        assert.equal(desc.ok, true, JSON.stringify(desc));

        const rel = await releaseWorkspaceForSandbox(workerProvider, {
            sandboxId: normalId,
            owner: OWNER_ANA,
            workspaceRef: ret.workspaceRef,
            signal: ac.signal,
        }, { computeReleaseConfirmed: true });
        assert.equal(rel.ok, true, JSON.stringify(rel));
        assert.equal(service.state().sandboxes[normalId], undefined);
        assert.ok(service.state().closedSandboxes[normalId]);
        assert.equal(fs.existsSync(path.join(repoRoot, "sandboxes", normalId, "cart")), false);

        const reretain = await retainWorkspaceForSandbox(workerProvider, {
            sandboxId: normalId,
            owner: OWNER_ANA,
            profileId: "p17",
            profileRevision: "r1",
            workspace: { schema: 1, root: "a", folder: "cart" },
            defaults: null,
            reservationKey: "resv-m4-normal-01",
            signal: ac.signal,
        });
        assert.equal(reretain.ok, false);
        assert.equal(reretain.code, "WORKSPACE_MISMATCH");

        // B. Preparing retain (persisted before clone finishes) -> worker reservationKey reconcile -> closed.
        await service.close();
        const prepId = "box-m4-preparing-normal";
        const prepKey = "resv-m4-prep-normal-01";
        const { createHash } = await import("node:crypto");
        const saved = JSON.parse(fs.readFileSync(stateFile, "utf8"));
        saved.sandboxes[prepId] = {
            sandboxId: prepId,
            owner: OWNER_ANA,
            repo: "cart",
            checkout: `sandboxes/${prepId}/cart`,
            workspaceRef: "wsref-m4-prep-000000000001",
            generation: "gen-m4-0001",
            workingRelativePath: "",
            folderSpecs: null,
            reservationKeyHash: createHash("sha256").update(prepKey).digest("hex"),
            status: "preparing",
            createdAt: Date.now(),
            updatedAt: Date.now(),
        };
        fs.writeFileSync(stateFile, JSON.stringify(saved, null, 2));
        await startService();

        const prepRel = await releaseWorkspaceForSandbox(workerProvider, {
            sandboxId: prepId,
            owner: OWNER_ANA,
            workspaceRef: null,
            reconcile: true,
            reservationKey: prepKey,
            signal: ac.signal,
        }, { computeReleaseConfirmed: true });
        assert.equal(prepRel.ok, true, JSON.stringify(prepRel));
        assert.equal(service.state().sandboxes[prepId], undefined);
        assert.ok(service.state().closedSandboxes[prepId]);
    });
});
