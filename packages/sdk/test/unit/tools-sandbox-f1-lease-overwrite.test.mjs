import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createRepoService, MARKER_FILE } from "../../examples/repo-workspaces/repo-service.mjs";
import { dropInheritedGitConfig } from "../helpers/git-fixture.mjs";

dropInheritedGitConfig();

describe("F1: live untagged Worker lease from another worker is never overwritten by a managed attach", () => {
    it("refuses POST /v1/leases with WORKSPACE_BUSY when another worker holds a live untagged lease for the same sessionId, preserving the Worker lease so Dedicated pin still refuses", async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ps-f1-"));
        const upstream = path.join(tmp, "upstream.git");
        const work = path.join(tmp, "work");
        const exportRoot = path.join(tmp, "git");
        fs.mkdirSync(exportRoot, { recursive: true });
        fs.writeFileSync(path.join(exportRoot, MARKER_FILE), "ok\n");
        execFileSync("git", ["init", "--bare", upstream], { stdio: "ignore" });
        execFileSync("git", ["clone", upstream, work], { stdio: "ignore" });
        execFileSync("git", ["-C", work, "config", "user.email", "test@example.com"], { stdio: "ignore" });
        execFileSync("git", ["-C", work, "config", "user.name", "Test"], { stdio: "ignore" });
        fs.writeFileSync(path.join(work, "README.md"), "f1\n");
        execFileSync("git", ["-C", work, "add", "README.md"], { stdio: "ignore" });
        execFileSync("git", ["-C", work, "commit", "-m", "init"], { stdio: "ignore" });
        execFileSync("git", ["-C", work, "push", "origin", "HEAD:refs/heads/main"], { stdio: "ignore" });

        const svc = createRepoService({
            root: exportRoot,
            rootName: "git",
            repos: { app: { remote: upstream } },
            isWorkerAlive: async () => true,
        });
        await svc.prepare();
        const url = await svc.listen(0, "127.0.0.1");
        try {
            const post = async (p, body) => {
                const res = await fetch(new URL(p, url), {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify(body),
                });
                return { status: res.status, body: await res.json() };
            };

            const sessId = "sess-f1-root";
            const clone = await post("/v1/clones", { repo: "app", rootSessionId: sessId });
            assert.equal(clone.status, 200);
            const checkout = clone.body.workspace?.folder ?? clone.body.checkout;

            // 1. Worker A takes a live untagged Worker lease for sessId.
            const workerLease = await post("/v1/leases", {
                checkout,
                sessionId: sessId,
                rootSessionId: sessId,
                workerNodeId: "worker-old",
                turnIndex: 0,
            });
            assert.equal(workerLease.body.ok, true);

            // 2. Worker B tries to attach the same sessionId tagged as Dedicated (e.g. deleted+restored as Dedicated).
            //    F1: MUST be refused with WORKSPACE_BUSY and MUST NOT overwrite Worker A's live untagged entry!
            const taggedLease = await post("/v1/leases", {
                checkout,
                sessionId: sessId,
                rootSessionId: sessId,
                workerNodeId: "worker-new",
                turnIndex: 1,
                toolsSandboxKind: "dedicated",
                owner: { provider: "dev", subject: "alice" },
            });
            assert.equal(taggedLease.body.ok, false, "tagged managed attach must NOT overwrite live untagged Worker lease from another worker");
            assert.equal(taggedLease.body.code, "WORKSPACE_BUSY");

            // 3. Dedicated pin must STILL see Worker A's live uncontrolled Worker lease and refuse with 409 WORKSPACE_BUSY.
            const pin = await post("/v1/clones/describe-sandbox", {
                checkout,
                rootSessionId: sessId,
                sandboxId: "sbx-f1",
                owner: { provider: "dev", subject: "alice" },
            });
            assert.equal(pin.status, 409);
            assert.equal(pin.body.error?.code ?? pin.body.code, "WORKSPACE_BUSY");
        } finally {
            await svc.close();
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });
});

describe("zm3: same worker also cannot overwrite its own live untagged Worker lease with a tagged managed attach", () => {
    it("refuses POST /v1/leases with WORKSPACE_BUSY when the SAME workerNodeId holds a live untagged lease for the same sessionId", async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ps-zm3-"));
        const upstream = path.join(tmp, "upstream.git");
        const work = path.join(tmp, "work");
        const exportRoot = path.join(tmp, "git");
        fs.mkdirSync(exportRoot, { recursive: true });
        fs.writeFileSync(path.join(exportRoot, MARKER_FILE), "ok\n");
        execFileSync("git", ["init", "--bare", upstream], { stdio: "ignore" });
        execFileSync("git", ["clone", upstream, work], { stdio: "ignore" });
        execFileSync("git", ["-C", work, "config", "user.email", "test@example.com"], { stdio: "ignore" });
        execFileSync("git", ["-C", work, "config", "user.name", "Test"], { stdio: "ignore" });
        fs.writeFileSync(path.join(work, "README.md"), "zm3\n");
        execFileSync("git", ["-C", work, "add", "README.md"], { stdio: "ignore" });
        execFileSync("git", ["-C", work, "commit", "-m", "init"], { stdio: "ignore" });
        execFileSync("git", ["-C", work, "push", "origin", "HEAD:refs/heads/main"], { stdio: "ignore" });

        const svc = createRepoService({
            root: exportRoot,
            rootName: "git",
            repos: { app: { remote: upstream } },
            isWorkerAlive: async () => true,
        });
        await svc.prepare();
        const url = await svc.listen(0, "127.0.0.1");
        try {
            const post = async (p, body) => {
                const res = await fetch(new URL(p, url), {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify(body),
                });
                return { status: res.status, body: await res.json() };
            };
            const sessId = "sess-zm3-root";
            const clone = await post("/v1/clones", { repo: "app", rootSessionId: sessId });
            const checkout = clone.body.workspace?.folder ?? clone.body.checkout;

            const workerLease = await post("/v1/leases", {
                checkout,
                sessionId: sessId,
                rootSessionId: sessId,
                workerNodeId: "worker-same",
                turnIndex: 0,
            });
            assert.equal(workerLease.body.ok, true);

            const taggedSameWorker = await post("/v1/leases", {
                checkout,
                sessionId: sessId,
                rootSessionId: sessId,
                workerNodeId: "worker-same",
                turnIndex: 1,
                toolsSandboxKind: "dedicated",
                owner: { provider: "dev", subject: "alice" },
            });
            assert.equal(taggedSameWorker.body.ok, false, "same worker must NOT overwrite its own live untagged Worker lease with a tagged managed attach");
            assert.equal(taggedSameWorker.body.code, "WORKSPACE_BUSY");
        } finally {
            await svc.close();
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });
});
