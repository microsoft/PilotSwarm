import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { SessionBlobStore } from "../../src/blob-store.ts";

function makeConnectionString() {
    const accountKey = Buffer.from("pilotswarm-test-key").toString("base64");
    return [
        "DefaultEndpointsProtocol=https",
        "AccountName=pilotswarmtest",
        `AccountKey=${accountKey}`,
        "EndpointSuffix=core.windows.net",
    ].join(";");
}

describe("SessionBlobStore", () => {
    it("archives the current session snapshot layout on dehydrate", async () => {
        // The post-disconnect contract: by the time we call dehydrate, the SDK
        // has either flushed durably or it never will. There is no race to
        // wait for; the directory either has the layout or it doesn't.
        const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "pilotswarm-blob-store-"));
        const sessionStateDir = path.join(baseDir, "session-state");
        const sessionId = "current-layout-session";
        const sessionDir = path.join(sessionStateDir, sessionId);

        const store = new SessionBlobStore(makeConnectionString(), "test-container", sessionStateDir);
        const uploads = [];
        const metadataWrites = [];

        store.containerClient = {
            getBlockBlobClient(name) {
                return {
                    async getProperties() {
                        throw Object.assign(new Error("BlobNotFound"), {
                            statusCode: 404,
                            code: "BlobNotFound",
                        });
                    },
                    async uploadFile(filePath) {
                        uploads.push({ name, filePath, exists: fs.existsSync(filePath) });
                    },
                    async upload(body) {
                        metadataWrites.push({ name, body: String(body) });
                    },
                    async deleteIfExists() {},
                    async downloadToFile() {
                        throw new Error("downloadToFile should not be called in this test");
                    },
                    async exists() {
                        return true;
                    },
                    url: `https://example.test/${name}`,
                };
            },
            async *listBlobsFlat() {},
        };

        // Write the layout synchronously, the way a healthy post-disconnect
        // session directory looks on disk.
        fs.mkdirSync(path.join(sessionDir, "checkpoints"), { recursive: true });
        fs.mkdirSync(path.join(sessionDir, "files"), { recursive: true });
        fs.writeFileSync(path.join(sessionDir, "workspace.yaml"), "cwd: /tmp\n", "utf-8");
        fs.writeFileSync(path.join(sessionDir, "checkpoints", "index.md"), "# checkpoint\n", "utf-8");
        fs.writeFileSync(path.join(sessionDir, "files", "README.md"), "workspace file\n", "utf-8");

        try {
            await store.dehydrate(sessionId, { reason: "cron" });

            expect(uploads).toHaveLength(1);
            expect(uploads[0].name).toBe(`${sessionId}.tar.gz`);
            expect(uploads[0].exists).toBe(true);
            expect(metadataWrites).toHaveLength(1);
            expect(metadataWrites[0].name).toBe(`${sessionId}.meta.json`);
            expect(JSON.parse(metadataWrites[0].body).reason).toBe("cron");
            expect(fs.existsSync(sessionDir)).toBe(false);
        } finally {
            fs.rmSync(baseDir, { recursive: true, force: true });
        }
    });

    it("rejects when the session directory is missing the required layout", async () => {
        // Single-shot semantics: if the dir is missing or empty when dehydrate
        // is called, that's terminal — the SDK will never produce more state
        // for this session.
        const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "pilotswarm-blob-store-empty-"));
        const sessionStateDir = path.join(baseDir, "session-state");
        const sessionId = "missing-layout-session";

        const store = new SessionBlobStore(makeConnectionString(), "test-container", sessionStateDir);
        store.containerClient = {
            getBlockBlobClient() {
                return {
                    async getProperties() {
                        throw Object.assign(new Error("BlobNotFound"), {
                            statusCode: 404,
                            code: "BlobNotFound",
                        });
                    },
                    async uploadFile() { throw new Error("uploadFile should not be called"); },
                    async upload() { throw new Error("upload should not be called"); },
                    async deleteIfExists() {},
                    async exists() { return false; },
                    url: "https://example.test/missing",
                };
            },
            async *listBlobsFlat() {},
        };

        try {
            await expect(store.dehydrate(sessionId, { reason: "cron" }))
                .rejects.toThrow(/Session state directory not ready during dehydrate/i);
        } finally {
            fs.rmSync(baseDir, { recursive: true, force: true });
        }
    });

    it("continues to accept the legacy events.jsonl snapshot layout", async () => {
        const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "pilotswarm-blob-store-legacy-"));
        const sessionStateDir = path.join(baseDir, "session-state");
        const sessionId = "legacy-session";
        const sessionDir = path.join(sessionStateDir, sessionId);

        const store = new SessionBlobStore(makeConnectionString(), "test-container", sessionStateDir);
        const uploads = [];

        store.containerClient = {
            getBlockBlobClient(name) {
                return {
                    async getProperties() {
                        throw Object.assign(new Error("BlobNotFound"), {
                            statusCode: 404,
                            code: "BlobNotFound",
                        });
                    },
                    async uploadFile(filePath) {
                        uploads.push({ name, filePath, exists: fs.existsSync(filePath) });
                    },
                    async upload() {},
                    async deleteIfExists() {},
                    async downloadToFile() {
                        throw new Error("downloadToFile should not be called in this test");
                    },
                    async exists() {
                        return true;
                    },
                    url: `https://example.test/${name}`,
                };
            },
            async *listBlobsFlat() {},
        };

        fs.mkdirSync(sessionDir, { recursive: true });
        fs.writeFileSync(path.join(sessionDir, "workspace.yaml"), "cwd: /tmp\n", "utf-8");
        fs.writeFileSync(path.join(sessionDir, "events.jsonl"), "{}\n", "utf-8");

        try {
            await store.dehydrate(sessionId, { reason: "legacy" });

            expect(uploads).toHaveLength(1);
            expect(uploads[0].name).toBe(`${sessionId}.tar.gz`);
            expect(fs.existsSync(sessionDir)).toBe(false);
        } finally {
            fs.rmSync(baseDir, { recursive: true, force: true });
        }
    });

    it("uses If-None-Match for create-only artifacts and translates blob conflicts", async () => {
        const store = new SessionBlobStore(makeConnectionString(), "test-container", os.tmpdir());
        const options = [];
        store.containerClient = {
            getBlockBlobClient() {
                return {
                    async upload(_body, _length, uploadOptions) {
                        options.push(uploadOptions);
                        if (uploadOptions.conditions) {
                            throw Object.assign(new Error("condition failed"), {
                                statusCode: 412,
                                code: "ConditionNotMet",
                            });
                        }
                    },
                };
            },
        };

        await store.uploadArtifact("s1", "replace.md", "replacement", "text/markdown");
        expect(options[0].conditions).toBeUndefined();
        await expect(store.uploadArtifact("s1", "new.md", "new", "text/markdown", { ifAbsent: true }))
            .rejects.toMatchObject({ code: "ARTIFACT_ALREADY_EXISTS", status: 409 });
        expect(options[1].conditions).toEqual({ ifNoneMatch: "*" });
    });

    it("preserves unrelated blob 409 errors on create-only uploads", async () => {
        const store = new SessionBlobStore(makeConnectionString(), "test-container", os.tmpdir());
        const original = Object.assign(new Error("lease conflict"), {
            statusCode: 409,
            code: "LeaseIdMismatchWithBlobOperation",
        });
        store.containerClient = {
            getBlockBlobClient() {
                return {
                    async upload() {
                        throw original;
                    },
                };
            },
        };

        await expect(store.uploadArtifact("s1", "new.md", "new", "text/markdown", { ifAbsent: true }))
            .rejects.toBe(original);
    });

    it("throws NotSupportedInManagedIdentityMode when generating a SAS URL in MI mode", () => {
        // MI-mode invariant: when the store is constructed via the
        // managed-identity factory branch (no shared-key credential),
        // generateArtifactSasUrl() must refuse with a typed error so
        // callers (portal) know to proxy the download through the
        // worker instead of relying on a shared-key SAS. This is the
        // contract the JSDoc on createSessionBlobStore() and on
        // generateArtifactSasUrl() promises; locking it in a test means
        // a future "helpful" fallback that silently mints a UDK SAS or
        // returns a public URL would break this assertion loudly.
        const fakeContainerClient = {
            getBlockBlobClient() {
                throw new Error("getBlockBlobClient should not be reached in MI-mode SAS test");
            },
            async *listBlobsFlat() {},
        };

        const store = new SessionBlobStore({
            containerClient: fakeContainerClient,
            containerName: "copilot-sessions",
            sharedKeyCredential: null,
            sessionStateDir: os.tmpdir(),
        });

        let caught;
        try {
            store.generateArtifactSasUrl("session-mi", "out.txt", 1);
        } catch (err) {
            caught = err;
        }

        expect(caught).toBeInstanceOf(Error);
        expect(caught.code).toBe("NotSupportedInManagedIdentityMode");
        expect(caught.message).toMatch(/managed-identity mode/i);
    });

    it("fails closed in dehydrate when the snapshot probe rejects", async () => {
        const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "pilotswarm-blob-store-probe-503-"));
        const sessionStateDir = path.join(baseDir, "session-state");
        const sessionId = "probe-503-dehydrate";
        const sessionDir = path.join(sessionStateDir, sessionId);

        const store = new SessionBlobStore(makeConnectionString(), "test-container", sessionStateDir);
        const uploads = [];
        const metadataWrites = [];
        const probeErr = Object.assign(new Error("Service unavailable"), {
            statusCode: 503,
            code: "ServerBusy",
        });

        store.containerClient = {
            getBlockBlobClient(name) {
                return {
                    async getProperties() {
                        throw probeErr;
                    },
                    async uploadFile(filePath) {
                        uploads.push({ name, filePath });
                    },
                    async upload(body) {
                        metadataWrites.push({ name, body: String(body) });
                    },
                    async deleteIfExists() {},
                    async exists() { return true; },
                    url: `https://example.test/${name}`,
                };
            },
            async *listBlobsFlat() {},
        };

        fs.mkdirSync(path.join(sessionDir, "checkpoints"), { recursive: true });
        fs.mkdirSync(path.join(sessionDir, "files"), { recursive: true });
        fs.writeFileSync(path.join(sessionDir, "workspace.yaml"), "cwd: /tmp\n", "utf-8");
        fs.writeFileSync(path.join(sessionDir, "checkpoints", "index.md"), "# checkpoint\n", "utf-8");

        try {
            await expect(store.dehydrate(sessionId, { reason: "eviction" })).rejects.toBe(probeErr);
            expect(uploads).toHaveLength(0);
            expect(metadataWrites).toHaveLength(0);
            expect(fs.existsSync(sessionDir)).toBe(true);
            expect(fs.readFileSync(path.join(sessionDir, "workspace.yaml"), "utf-8")).toBe("cwd: /tmp\n");
        } finally {
            fs.rmSync(baseDir, { recursive: true, force: true });
        }
    });

    it("fails closed in checkpoint when the snapshot probe rejects", async () => {
        const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "pilotswarm-blob-store-probe-timeout-"));
        const sessionStateDir = path.join(baseDir, "session-state");
        const sessionId = "probe-timeout-checkpoint";
        const sessionDir = path.join(sessionStateDir, sessionId);

        const store = new SessionBlobStore(makeConnectionString(), "test-container", sessionStateDir);
        const uploads = [];
        const metadataWrites = [];
        const probeErr = Object.assign(new Error("request timed out"), {
            code: "ETIMEDOUT",
        });

        store.containerClient = {
            getBlockBlobClient(name) {
                return {
                    async getProperties() {
                        throw probeErr;
                    },
                    async uploadFile(filePath) {
                        uploads.push({ name, filePath });
                    },
                    async upload(body) {
                        metadataWrites.push({ name, body: String(body) });
                    },
                    async deleteIfExists() {},
                    async exists() { return true; },
                    url: `https://example.test/${name}`,
                };
            },
            async *listBlobsFlat() {},
        };

        fs.mkdirSync(path.join(sessionDir, "checkpoints"), { recursive: true });
        fs.writeFileSync(path.join(sessionDir, "workspace.yaml"), "cwd: /tmp\n", "utf-8");
        fs.writeFileSync(path.join(sessionDir, "checkpoints", "index.md"), "# checkpoint\n", "utf-8");

        try {
            await expect(store.checkpoint(sessionId)).rejects.toBe(probeErr);
            expect(uploads).toHaveLength(0);
            expect(metadataWrites).toHaveLength(0);
            expect(fs.existsSync(sessionDir)).toBe(true);
            expect(fs.readFileSync(path.join(sessionDir, "workspace.yaml"), "utf-8")).toBe("cwd: /tmp\n");
        } finally {
            fs.rmSync(baseDir, { recursive: true, force: true });
        }
    });

    it("treats a 404 without BlobNotFound as an unknown probe failure", async () => {
        const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "pilotswarm-blob-store-404-"));
        const sessionStateDir = path.join(baseDir, "session-state");
        const sessionId = "probe-unknown-404";
        const sessionDir = path.join(sessionStateDir, sessionId);

        const store = new SessionBlobStore(makeConnectionString(), "test-container", sessionStateDir);
        const uploads = [];
        const metadataWrites = [];
        let nextError = null;

        store.containerClient = {
            getBlockBlobClient(name) {
                return {
                    async getProperties() {
                        throw nextError;
                    },
                    async uploadFile(filePath) {
                        uploads.push({ name, filePath });
                    },
                    async upload(body) {
                        metadataWrites.push({ name, body: String(body) });
                    },
                    async deleteIfExists() {},
                    async exists() { return false; },
                    url: `https://example.test/${name}`,
                };
            },
            async *listBlobsFlat() {},
        };

        fs.mkdirSync(path.join(sessionDir, "checkpoints"), { recursive: true });
        fs.writeFileSync(path.join(sessionDir, "workspace.yaml"), "cwd: /tmp\n", "utf-8");
        fs.writeFileSync(path.join(sessionDir, "checkpoints", "index.md"), "# checkpoint\n", "utf-8");

        const unknownErrors = [
            Object.assign(new Error("Not Found"), { statusCode: 404 }),
            Object.assign(new Error("ContainerNotFound"), { statusCode: 404, code: "ContainerNotFound" }),
            Object.assign(new Error("ContainerNotFound"), {
                statusCode: 404,
                code: "RestError",
                details: { errorCode: "ContainerNotFound" },
            }),
            Object.assign(new Error("Wrong status with BlobNotFound code"), {
                statusCode: 503,
                code: "BlobNotFound",
            }),
        ];

        try {
            for (const err of unknownErrors) {
                nextError = err;
                await expect(store.probeSnapshot(sessionId)).rejects.toBe(err);
                await expect(store.checkpoint(sessionId)).rejects.toBe(err);
                await expect(store.dehydrate(sessionId, { reason: "eviction" })).rejects.toBe(err);
                expect(uploads).toHaveLength(0);
                expect(metadataWrites).toHaveLength(0);
                expect(fs.existsSync(sessionDir)).toBe(true);
            }

            // Genuine Azure BlobNotFound 404s (both code and details.errorCode shapes) mean absent.
            nextError = Object.assign(new Error("BlobNotFound"), {
                statusCode: 404,
                code: "BlobNotFound",
            });
            await expect(store.probeSnapshot(sessionId)).resolves.toEqual({ exists: false, version: 0 });

            nextError = Object.assign(new Error("BlobNotFound"), {
                statusCode: 404,
                code: "RestError",
                details: { errorCode: "BlobNotFound" },
            });
            await expect(store.probeSnapshot(sessionId)).resolves.toEqual({ exists: false, version: 0 });
        } finally {
            fs.rmSync(baseDir, { recursive: true, force: true });
        }
    });

    it("preserves a versioned snapshot across a transient probe failure until recovery", async () => {
        const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "pilotswarm-blob-store-recover-"));
        const sessionStateDir = path.join(baseDir, "session-state");
        const sessionId = "probe-transient-versioned";
        const sessionDir = path.join(sessionStateDir, sessionId);

        const store = new SessionBlobStore(makeConnectionString(), "test-container", sessionStateDir);
        const uploads = [];
        const metadataWrites = [];
        const probeErr = Object.assign(new Error("Throttled"), {
            statusCode: 503,
            code: "ServerBusy",
        });
        let probeCalls = 0;

        store.containerClient = {
            getBlockBlobClient(name) {
                return {
                    async getProperties() {
                        probeCalls += 1;
                        if (probeCalls <= 2) throw probeErr;
                        return {
                            metadata: { psver: "2", psturnkey: "t2", pssha: "abc123" },
                            etag: "\"e2\"",
                        };
                    },
                    async uploadFile(filePath) {
                        uploads.push({ name, filePath });
                    },
                    async upload(body) {
                        metadataWrites.push({ name, body: String(body) });
                    },
                    async deleteIfExists() {},
                    async exists() { return true; },
                    url: `https://example.test/${name}`,
                };
            },
            async *listBlobsFlat() {},
        };

        fs.mkdirSync(path.join(sessionDir, "checkpoints"), { recursive: true });
        fs.writeFileSync(path.join(sessionDir, "workspace.yaml"), "cwd: /tmp\n", "utf-8");
        fs.writeFileSync(path.join(sessionDir, "checkpoints", "index.md"), "# checkpoint\n", "utf-8");

        try {
            // While storage throttles HEAD, both checkpoint and dehydrate fail closed and keep local state.
            await expect(store.checkpoint(sessionId)).rejects.toBe(probeErr);
            await expect(store.dehydrate(sessionId, { reason: "eviction" })).rejects.toBe(probeErr);
            expect(uploads).toHaveLength(0);
            expect(metadataWrites).toHaveLength(0);
            expect(fs.existsSync(sessionDir)).toBe(true);

            // Once storage recovers and reports the versioned head, checkpoint skips upload and
            // dehydrate degrades cleanly to local release without uploading.
            await store.checkpoint(sessionId);
            expect(uploads).toHaveLength(0);
            expect(metadataWrites).toHaveLength(0);
            expect(fs.existsSync(sessionDir)).toBe(true);

            await store.dehydrate(sessionId, { reason: "eviction" });
            expect(uploads).toHaveLength(0);
            expect(metadataWrites).toHaveLength(0);
            expect(fs.existsSync(sessionDir)).toBe(false);
        } finally {
            fs.rmSync(baseDir, { recursive: true, force: true });
        }
    });
});
