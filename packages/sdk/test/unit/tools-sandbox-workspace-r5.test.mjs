/**
 * Unit 3 Round-5 review RED/GREEN tests:
 * - R5-M1: Dedicated pins mint one workspaceRef per (clone, sandboxId, owner);
 *   sbx-1's ref cannot unpin sbx-2, and the clone stays pinned (blocking Worker
 *   attaches, lock removal, and idle cleanup) until every pin is released.
 * - r5-m1: POST /v1/sandboxes/retain requires refMintToken (or hostToken) when
 *   configured and never echoes an existing hold's workspaceRef to an
 *   unauthenticated caller.
 * - r5-m2: POST /v1/sandboxes/retain refuses to attach a caller's reservationKey
 *   to an existing keyless preparing record (no first-writer hijack).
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
const HOST_TOKEN = "r5-privileged-host-token";
const MINT_TOKEN = "r5-worker-mint-only-token";

describe("Review R5-M1, r5-m1, r5-m2: per-pin Dedicated workspaceRef and retain auth/key hardening", { skip: linuxOnly }, () => {
    let fixture;
    let baseDir;
    let repoRoot;
    let stateFile;
    let service;
    let serviceUrl;
    let clockMs;
    let workerProvider;

    before(async () => {
        fixture = await createGitFixture();
        baseDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-tsbx-r5-")));
        repoRoot = path.join(baseDir, "a");
        stateFile = path.join(baseDir, "state.json");
        fs.mkdirSync(repoRoot, { recursive: true });
        fs.writeFileSync(path.join(repoRoot, MARKER_FILE), "ok\n");
        clockMs = Date.parse("2026-12-16T00:00:00Z");

        service = createRepoService({
            root: repoRoot,
            rootName: "a",
            stateFile,
            hostToken: HOST_TOKEN,
            refMintToken: MINT_TOKEN,
            repos: { cart: { remote: fixture.remote } },
            runGit: (args) => git(args),
            now: () => clockMs,
            idleMs: 1000,
            log: () => {},
        });
        await service.prepare();
        serviceUrl = await service.listen(0);

        workerProvider = createRepoWorkspaceProvider({
            roots: [{ name: "a", path: repoRoot }],
            serviceUrls: { a: serviceUrl },
            mintToken: MINT_TOKEN,
        });
    });

    after(async () => {
        await service?.close();
        await fixture?.cleanup();
        fs.rmSync(baseDir, { recursive: true, force: true });
    });

    it("R5-M1: two Dedicated sandboxes on one clone get distinct refs; sbx-1's ref cannot unpin sbx-2 and clone stays pinned until both release", async () => {
        const ac = new AbortController();
        // Create session clone for tree-r5.
        const cloneRes = await fetch(new URL("/v1/clones", serviceUrl), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ rootSessionId: "tree-r5", repo: "cart", sessionId: "sess-1" }),
        });
        assert.equal(cloneRes.status, 200);
        const cloneInfo = await cloneRes.json();
        const checkout = cloneInfo.folder ?? "sessions/tree-r5/cart";
        assert.equal(checkout, "sessions/tree-r5/cart");

        // Pin sbx-1 and sbx-2 (same session tree, same clone) via describe-sandbox.
        const desc1 = await describeWorkspaceForSandbox(workerProvider, {
            owner: OWNER_ANA,
            profileId: "p17",
            profileRevision: "r1",
            target: {
                lifetime: "dedicated",
                sandboxId: "sbx-r5-1",
                sessionId: "sess-1",
                rootSessionId: "tree-r5",
                workspace: { schema: 1, root: "a", folder: checkout },
                defaults: null,
            },
            signal: ac.signal,
        });
        assert.equal(desc1.ok, true, JSON.stringify(desc1));

        const desc2 = await describeWorkspaceForSandbox(workerProvider, {
            owner: OWNER_ANA,
            profileId: "p17",
            profileRevision: "r1",
            target: {
                lifetime: "dedicated",
                sandboxId: "sbx-r5-2",
                sessionId: "sess-2",
                rootSessionId: "tree-r5",
                workspace: { schema: 1, root: "a", folder: checkout },
                defaults: null,
            },
            signal: ac.signal,
        });
        assert.equal(desc2.ok, true, JSON.stringify(desc2));

        // Fetch raw per-pin refs directly to verify they are distinct and idempotent.
        const raw1 = await (await fetch(new URL("/v1/clones/describe-sandbox", serviceUrl), {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${MINT_TOKEN}` },
            body: JSON.stringify({ checkout, rootSessionId: "tree-r5", sandboxId: "sbx-r5-1", owner: OWNER_ANA }),
        })).json();
        const raw2 = await (await fetch(new URL("/v1/clones/describe-sandbox", serviceUrl), {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${MINT_TOKEN}` },
            body: JSON.stringify({ checkout, rootSessionId: "tree-r5", sandboxId: "sbx-r5-2", owner: OWNER_ANA }),
        })).json();
        assert.match(raw1.workspaceRef, /^wsref-/);
        assert.match(raw2.workspaceRef, /^wsref-/);
        assert.notEqual(raw1.workspaceRef, raw2.workspaceRef, "each Dedicated pin MUST receive its own distinct workspaceRef");

        // Cross-release attack: sbx-1's workspaceRef MUST NOT release sbx-2's pin!
        const crossRelease = await releaseWorkspaceForSandbox(workerProvider, {
            sandboxId: "sbx-r5-2",
            owner: OWNER_ANA,
            workspaceRef: raw1.workspaceRef,
            lifetime: "dedicated",
            signal: ac.signal,
        }, { computeReleaseConfirmed: true });
        assert.equal(crossRelease.ok, false, "sbx-1's workspaceRef must NOT unpin sbx-2");
        assert.equal(crossRelease.code, "WORKSPACE_MISMATCH");

        // Release sbx-1 with its own ref -> succeeds, leaving sbx-2 still pinned!
        const rel1 = await releaseWorkspaceForSandbox(workerProvider, {
            sandboxId: "sbx-r5-1",
            owner: OWNER_ANA,
            workspaceRef: raw1.workspaceRef,
            lifetime: "dedicated",
            signal: ac.signal,
        }, { computeReleaseConfirmed: true });
        assert.equal(rel1.ok, true, JSON.stringify(rel1));

        // While sbx-2 remains pinned:
        // (a) Uncontrolled Worker attach (no workspaceRef) is REFUSED.
        const workerAttach = await workerProvider.ensureAttached({
            sessionId: "sess-worker",
            rootSessionId: "tree-r5",
            workerNodeId: "w1",
            turnIndex: 1,
            revision: 1,
            workspace: { schema: 1, root: "a", folder: checkout },
        });
        assert.equal(workerAttach.ok, false);
        assert.equal(workerAttach.code, "WORKSPACE_FORBIDDEN");

        // (b) Released sbx-1 ref is REFUSED.
        const staleRefAttach = await workerProvider.ensureAttached({
            sessionId: "sess-1",
            rootSessionId: "tree-r5",
            workerNodeId: "w1",
            turnIndex: 2,
            revision: 1,
            owner: OWNER_ANA,
            workspaceRef: raw1.workspaceRef,
            workspace: { schema: 1, root: "a", folder: checkout },
        });
        assert.equal(staleRefAttach.ok, false);
        assert.equal(staleRefAttach.code, "WORKSPACE_FORBIDDEN");

        // (c) Still-active sbx-2 ref SUCCEEDS and stale lock is NOT deleted.
        const lockFile = path.join(repoRoot, checkout, ".git", "index.lock");
        fs.writeFileSync(lockFile, "active-writer\n");
        const activeRefAttach = await workerProvider.ensureAttached({
            sessionId: "sess-2",
            rootSessionId: "tree-r5",
            workerNodeId: "w1",
            turnIndex: 2,
            revision: 1,
            owner: OWNER_ANA,
            workspaceRef: raw2.workspaceRef,
            workspace: { schema: 1, root: "a", folder: checkout },
        });
        assert.equal(activeRefAttach.ok, true, JSON.stringify(activeRefAttach));
        assert.equal(fs.existsSync(lockFile), true, "Git lock file must NOT be removed while sbx-2 is pinned");
        await workerProvider.release({
            sessionId: "sess-2",
            rootSessionId: "tree-r5",
            workerNodeId: "w1",
            turnIndex: 2,
            revision: 1,
            reason: "turn-end",
            workspace: { schema: 1, root: "a", folder: checkout },
        });

        // (d) Idle cleanup does NOT remove the clone while sbx-2 is still pinned.
        clockMs += 10_000;
        const removedWhilePinned = await service.removeIdleClones();
        assert.equal(removedWhilePinned.length, 0, "clone must not be idle-removed while sbx-2 pin remains");

        // Finally release sbx-2 with its own ref -> clone becomes unpinned.
        const rel2 = await releaseWorkspaceForSandbox(workerProvider, {
            sandboxId: "sbx-r5-2",
            owner: OWNER_ANA,
            workspaceRef: raw2.workspaceRef,
            lifetime: "dedicated",
            signal: ac.signal,
        }, { computeReleaseConfirmed: true });
        assert.equal(rel2.ok, true, JSON.stringify(rel2));
        fs.rmSync(lockFile, { force: true });

        // An uncontrolled Worker attach is still refused: a sandbox used the clone.
        const workerAfterUnpin = await workerProvider.ensureAttached({
            sessionId: "sess-worker-after",
            rootSessionId: "tree-r5",
            workerNodeId: "w1",
            turnIndex: 3,
            revision: 1,
            workspace: { schema: 1, root: "a", folder: checkout },
        });
        assert.equal(workerAfterUnpin.code, "WORKSPACE_FORBIDDEN", JSON.stringify(workerAfterUnpin));
    });

    it("r5-m1: POST /v1/sandboxes/retain requires mint token and never echoes an existing hold's workspaceRef to unauthenticated callers", async () => {
        const ac = new AbortController();
        // Unauthenticated retain is refused with 403.
        const unauthCreate = await fetch(new URL("/v1/sandboxes/retain", serviceUrl), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ sandboxId: "box-r5-unauth", owner: OWNER_ANA, repo: "cart" }),
        });
        assert.equal(unauthCreate.status, 403);

        // Authorized retain creates the hold.
        const ret = await retainWorkspaceForSandbox(workerProvider, {
            sandboxId: "box-r5-auth",
            owner: OWNER_ANA,
            profileId: "p17",
            profileRevision: "r1",
            workspace: { schema: 1, root: "a", folder: "cart" },
            defaults: null,
            signal: ac.signal,
        });
        assert.equal(ret.ok, true, JSON.stringify(ret));

        // Unauthenticated replay MUST get 403 and MUST NOT leak workspaceRef!
        const unauthReplay = await fetch(new URL("/v1/sandboxes/retain", serviceUrl), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ sandboxId: "box-r5-auth", owner: OWNER_ANA, repo: "cart" }),
        });
        assert.equal(unauthReplay.status, 403);
        const body = await unauthReplay.json();
        assert.equal(body.workspaceRef, undefined);
    });

    it("r5-m2: POST /v1/sandboxes/retain refuses to attach a caller's reservationKey to an existing keyless record", async () => {
        const ac = new AbortController();
        // Create an existing keyless record first.
        const keyless = await retainWorkspaceForSandbox(workerProvider, {
            sandboxId: "box-r5-keyless",
            owner: OWNER_ANA,
            profileId: "p17",
            profileRevision: "r1",
            workspace: { schema: 1, root: "a", folder: "cart" },
            defaults: null,
            signal: ac.signal,
        });
        assert.equal(keyless.ok, true, JSON.stringify(keyless));

        // Attempting to attach a reservationKey to that existing keyless record MUST be refused (409).
        const hijackRes = await fetch(new URL("/v1/sandboxes/retain", serviceUrl), {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${MINT_TOKEN}` },
            body: JSON.stringify({
                sandboxId: "box-r5-keyless",
                owner: OWNER_ANA,
                repo: "cart",
                reservationKey: "resv-hijack-attempt-1234",
            }),
        });
        assert.equal(hijackRes.status, 409, "attaching a reservationKey to an existing keyless record must be refused");
    });
});
