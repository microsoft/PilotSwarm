import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
    canonicalToolsSandboxOwnerId,
    workspacePersonFolderName,
    formatToolsSandboxOwnerId,
} from "../../dist/index.js";
import { MARKER_FILE } from "../../examples/repo-workspaces/repo-service.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLE_DIR = path.resolve(HERE, "../../examples/repo-workspaces");

describe("X2: repo-service.mjs standalone zero-dependency startup & SDK helper parity", () => {
    it("starts repo-service.mjs from a copied examples/repo-workspaces directory outside any node_modules tree (Dockerfile.repo-cache parity)", async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ps-x2-standalone-"));
        const appDir = path.join(tmp, "repo-workspaces");
        const exportRoot = path.join(tmp, "ws-git");
        fs.mkdirSync(appDir, { recursive: true });
        fs.mkdirSync(exportRoot, { recursive: true });
        fs.writeFileSync(path.join(exportRoot, MARKER_FILE), "ok\n");
        // Copy the exact standalone repo-service files copied by deploy/Dockerfile.repo-cache (zero npm packages)
        for (const name of ["repo-service.mjs", "sandbox-remote.mjs"]) {
            fs.copyFileSync(path.join(EXAMPLE_DIR, name), path.join(appDir, name));
        }

        const child = spawn(process.execPath, [path.join(appDir, "repo-service.mjs")], {
            cwd: appDir,
            env: {
                PATH: process.env.PATH,
                REPO_SERVICE_ROOT: exportRoot,
                REPO_SERVICE_HOST: "127.0.0.1",
                // Any free port. The service prints the one that it got.
                REPO_SERVICE_PORT: "0",
                REPO_SERVICE_REPOS: "{}",
                REPO_SERVICE_STATE_FILE: path.join(tmp, "state.json"),
                REPO_SERVICE_REFRESH_S: "0",
            },
            stdio: ["ignore", "pipe", "pipe"],
        });

        let stdout = "";
        child.stdout.on("data", (d) => { stdout += String(d); });
        let stderr = "";
        child.stderr.on("data", (d) => { stderr += String(d); });

        try {
            const deadline = Date.now() + 4_000;
            let ready = false;
            while (Date.now() < deadline) {
                if (child.exitCode !== null) {
                    assert.fail(`repo-service.mjs exited early with code ${child.exitCode}:\n${stderr}`);
                }
                const url = /listening at (http:\S+)\n/.exec(stdout)?.[1];
                try {
                    const res = await fetch(`${url}/v1/clones?rootSessionId=x2-probe`);
                    if (res.ok) {
                        const body = await res.json();
                        assert.ok(Array.isArray(body.clones));
                        ready = true;
                        break;
                    }
                } catch {}
                await new Promise((r) => setTimeout(r, 80));
            }
            assert.equal(ready, true, `repo-service.mjs did not respond on /v1/clones:\n${stderr}`);
        } finally {
            if (child.exitCode === null && child.signalCode === null) {
                child.kill("SIGTERM");
                await new Promise((resolve) => child.once("exit", resolve));
            }
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("repo-service.mjs pure owner helpers match SDK exports byte-for-byte", async () => {
        const mod = await import("../../examples/repo-workspaces/repo-service.mjs");
        assert.equal(typeof mod.personFolderNameForOwner, "function", "repo-service.mjs must export personFolderNameForOwner for parity test");
        assert.equal(typeof mod.formatSandboxOwnerId, "function", "repo-service.mjs must export formatSandboxOwnerId for parity test");

        const samples = [
            { provider: "dev", subject: "alice", email: "alice@dev.local", displayName: "Alice" },
            { provider: "dev", subject: "alice" },
            { provider: "proxy", subject: "alice@dev.local", email: "alice@dev.local" },
            { provider: "oauth2-proxy", subject: "auth0|5f7c8ec7a9b1" },
            { provider: "entra", subject: "_abc-123" },
            { provider: "proxy", subject: "o'brien@contoso.com" },
            { provider: "ad", subject: "DOMAIN\\alice" },
            { provider: "dev", subject: "../../etc/passwd" },
            { provider: "anonymous", subject: "anon" },
            { provider: "system", subject: "system" },
        ];
        for (const s of samples) {
            assert.equal(mod.personFolderNameForOwner(s, false), workspacePersonFolderName(s, false), `folder mismatch for ${JSON.stringify(s)}`);
            assert.equal(mod.personFolderNameForOwner(s, true), workspacePersonFolderName(s, true), `system folder mismatch for ${JSON.stringify(s)}`);
            assert.equal(mod.formatSandboxOwnerId(s), canonicalToolsSandboxOwnerId(s), `canonical ownerId mismatch for ${JSON.stringify(s)}`);
            if (s.provider !== "system") {
                assert.equal(mod.formatSandboxOwnerId(s), formatToolsSandboxOwnerId(s), `formatToolsSandboxOwnerId mismatch for ${JSON.stringify(s)}`);
            }
        }
        assert.equal(mod.personFolderNameForOwner(null, false), workspacePersonFolderName(null, false));
        assert.throws(() => mod.formatSandboxOwnerId({ provider: "bad:prov", subject: "alice" }));
        assert.throws(() => mod.formatSandboxOwnerId({ provider: "dev", subject: "bad\nsub" }));
    });
});
