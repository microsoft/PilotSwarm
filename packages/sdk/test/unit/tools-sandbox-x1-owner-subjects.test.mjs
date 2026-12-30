import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
    isValidToolsSandboxOwnerSubject,
    isValidToolsSandboxOwnerId,
    canonicalToolsSandboxOwnerId,
    workspacePersonFolderName,
    normalizeWorkspaceSandboxOwner,
} from "../../dist/index.js";
import { createHomeProvider } from "../../examples/repo-workspaces/home-provider.mjs";
import { MARKER_FILE } from "../../examples/repo-workspaces/repo-service.mjs";

const OPAQUE_IDP_OWNERS = [
    { label: "Auth0 pipe subject", provider: "oauth2-proxy", subject: "auth0|5f7c8ec7a9b1" },
    { label: "Entra underscore subject", provider: "entra", subject: "_abc-123" },
    { label: "Hyphen-leading subject", provider: "entra", subject: "-abc-123" },
    { label: "Apostrophe email subject", provider: "proxy", subject: "o'brien@contoso.com" },
    { label: "Windows DOMAIN\\user subject", provider: "ad", subject: "DOMAIN\\alice" },
];

describe("X1: opaque IdP owner subjects and path-traversal safety", () => {
    it("accepts opaque IdP subjects (Auth0 |, _abc, apostrophe email, DOMAIN\\alice) for managed sandboxes", () => {
        for (const o of OPAQUE_IDP_OWNERS) {
            assert.equal(isValidToolsSandboxOwnerSubject(o.subject), true, `expected valid subject for ${o.label}: ${o.subject}`);
            const id = canonicalToolsSandboxOwnerId(o);
            assert.equal(id, `${o.provider}:${o.subject}`);
            assert.equal(isValidToolsSandboxOwnerId(id), true, `expected valid ownerId for ${o.label}`);
        }
    });

    it("refuses control chars, empty, whitespace-padded, or >256-char subjects on canonicalToolsSandboxOwnerId", () => {
        assert.equal(isValidToolsSandboxOwnerSubject(""), false);
        for (const bad of ["   ", "alice\nbob", "alice\r\nbob", "alice\0bob", " alice", "alice ", "x".repeat(257)]) {
            assert.equal(isValidToolsSandboxOwnerSubject(bad), false, `expected invalid subject: ${JSON.stringify(bad)}`);
            if (bad.trim().length > 0 && bad === bad.trim()) assert.throws(
                () => canonicalToolsSandboxOwnerId({ provider: "dev", subject: bad }),
                (err) => err?.code === "INVALID_INPUT",
                `expected INVALID_INPUT for ${JSON.stringify(bad)}`,
            );
        }
    });

    it("exports non-throwing tryCanonicalToolsSandboxOwnerId returning null for invalid owners (Worker create safe)", async () => {
        const sdk = await import("../../dist/index.js");
        assert.equal(typeof sdk.tryCanonicalToolsSandboxOwnerId, "function", "tryCanonicalToolsSandboxOwnerId must be exported");
        assert.equal(sdk.tryCanonicalToolsSandboxOwnerId({ provider: "oauth2-proxy", subject: "auth0|5f7c8ec7" }), "oauth2-proxy:auth0|5f7c8ec7");
        assert.equal(sdk.tryCanonicalToolsSandboxOwnerId({ provider: "dev", subject: "alice\nbob" }), null);
        assert.equal(sdk.tryCanonicalToolsSandboxOwnerId({ provider: "bad:provider", subject: "alice" }), null);
        assert.equal(sdk.tryCanonicalToolsSandboxOwnerId(null), null);
    });

    it("never produces a home folder outside users/ even when subject or email contains / or ..", async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ps-x1-home-"));
        const homeRoot = path.join(tmp, "home");
        fs.mkdirSync(path.join(homeRoot, "users"), { recursive: true });
        fs.writeFileSync(path.join(homeRoot, MARKER_FILE), "ok\n");
        const usersReal = fs.realpathSync(path.join(homeRoot, "users"));
        try {
            const ownerBySession = new Map();
            const hp = createHomeProvider({
                root: { name: "home", path: homeRoot },
                seedDir: null,
                getCatalog: () => ({ getSession: async (id) => ({ owner: ownerBySession.get(id) ?? null, isSystem: false }) }),
            });
            const adversarial = [
                { provider: "dev", subject: "../../etc/passwd" },
                { provider: "dev", subject: "../escape" },
                { provider: "dev", subject: ".." },
                { provider: "dev", subject: "a/b/../c" },
                { provider: "dev", subject: "alice", email: "../../evil@example.com" },
                { provider: "dev", subject: "alice", email: ".." },
                { provider: "dev", subject: "alice", email: "." },
            ];
            let idx = 0;
            for (const raw of adversarial) {
                const sid = `s-${++idx}`;
                const owner = normalizeWorkspaceSandboxOwner(raw);
                ownerBySession.set(sid, owner);
                const folderName = workspacePersonFolderName(owner, false);
                assert.ok(folderName.length > 0 && !folderName.includes("/") && !folderName.includes("\\"), `unsafe folderName: ${folderName}`);
                assert.notEqual(folderName, ".");
                assert.notEqual(folderName, "..");
                const resolved = path.resolve(usersReal, folderName);
                assert.equal(path.dirname(resolved), usersReal, `folder ${folderName} escaped users/: ${resolved}`);

                const defaults = await hp.defaultFolders({ sessionId: sid, rootSessionId: sid, owner, isSystem: false });
                assert.equal(defaults.home.folder, `users/${folderName}`);
                const att = await hp.ensureAttached({
                    sessionId: sid,
                    rootSessionId: sid,
                    workspace: { schema: 1, root: "home", folder: defaults.home.folder },
                    revision: 1,
                    workerNodeId: "w-1",
                    turnIndex: 0,
                    owner,
                });
                assert.equal(att.ok, true, `attach failed for ${JSON.stringify(raw)}: ${att.message}`);
                const attReal = fs.realpathSync(att.path);
                assert.equal(path.dirname(attReal), usersReal, `attached path escaped users/: ${attReal}`);
            }
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });
});

describe("zm1 & zm2: raw subject validation (no silent trimming) and no raw subject quoting in refusal messages", () => {
    it("zm1: refuses whitespace-edged subjects on canonicalToolsSandboxOwnerId, tryCanonicalToolsSandboxOwnerId, normalizeWorkspaceSandboxOwner, and repo-service formatSandboxOwnerId", async () => {
        const sdk = await import("../../dist/index.js");
        const repoSvc = await import("../../examples/repo-workspaces/repo-service.mjs");
        for (const edged of [" bob", "bob ", "\tbob", "bob\t"]) {
            assert.equal(sdk.tryCanonicalToolsSandboxOwnerId({ provider: "dev", subject: edged }), null, `tryCanonical must return null for ${JSON.stringify(edged)}`);
            assert.equal(sdk.normalizeWorkspaceSandboxOwner({ provider: "dev", subject: edged }), null, `normalize must return null for ${JSON.stringify(edged)}`);
            assert.throws(
                () => sdk.canonicalToolsSandboxOwnerId({ provider: "dev", subject: edged }),
                (err) => err?.code === "INVALID_INPUT",
                `canonicalToolsSandboxOwnerId must throw INVALID_INPUT for ${JSON.stringify(edged)}`,
            );
            assert.throws(
                () => repoSvc.formatSandboxOwnerId({ provider: "dev", subject: edged }),
                `repo-service formatSandboxOwnerId must throw for ${JSON.stringify(edged)}`,
            );
        }
    });

    it("zm2: owner subject refusal messages never quote the raw subject", async () => {
        const sdk = await import("../../dist/index.js");
        const repoSvc = await import("../../examples/repo-workspaces/repo-service.mjs");
        const secretSub = "secret-bad\nsubject-999";
        let sdkMsg = "";
        try { sdk.canonicalToolsSandboxOwnerId({ provider: "dev", subject: secretSub }); } catch (e) { sdkMsg = String(e?.message ?? ""); }
        assert.ok(sdkMsg.length > 0);
        assert.equal(sdkMsg.includes("secret-bad"), false, `SDK refusal must not quote raw subject: ${sdkMsg}`);
        let repoMsg = "";
        try { repoSvc.formatSandboxOwnerId({ provider: "dev", subject: secretSub }); } catch (e) { repoMsg = String(e?.message ?? ""); }
        assert.ok(repoMsg.length > 0);
        assert.equal(repoMsg.includes("secret-bad"), false, `repo-service refusal must not quote raw subject: ${repoMsg}`);
    });
});
