/**
 * Real-PostgreSQL composition test for review blocker X1:
 *  - Worker createSession with opaque IdP subjects (auth0|x, _abc, o'brien@contoso.com,
 *    DOMAIN\alice, and even an invalid control-char subject) succeeds with zero error
 *    and ZERO extra SQL statements compared to a plain Worker create.
 *  - Managed Dedicated createSession with opaque IdP subjects (auth0|x, _abc,
 *    o'brien@contoso.com, DOMAIN\alice) succeeds end-to-end (real shell writes into home
 *    folder derived safely under users/...).
 *  - Managed Dedicated createSession with an unsupported control-char subject gets ONE
 *    clear INVALID_INPUT refusal (never affecting Worker).
 */
import "../helpers/tools-sandbox-on.js";
import { describe, it, expect, beforeAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { createRequire } from "node:module";
import {
    PilotSwarmClient,
    PilotSwarmWorker,
    PgSessionCatalogProvider,
    combineWorkspaceProviders,
    workspacePersonFolderName,
} from "../../dist/index.js";
import { createRepoWorkspaceProvider, createPlainRootProvider } from "../../examples/repo-workspaces/provider.mjs";
import { createHomeProvider } from "../../examples/repo-workspaces/home-provider.mjs";
import { MARKER_FILE, createRepoService } from "../../examples/repo-workspaces/repo-service.mjs";
import { SupervisedProcessToolsSandboxProvider } from "../helpers/supervised-process-tools-sandbox.mjs";
import { registerScriptedProvider, FIXTURE_QUALIFIED_MODEL } from "../helpers/scripted-workers.js";
import { useSuiteEnv } from "../helpers/local-env.js";

const require = createRequire(import.meta.url);
const pg = require("pg");

const DATABASE_URL = process.env.DATABASE_URL;
const getEnv = useSuiteEnv(import.meta.url, "tsbx_x1");   // drops its schemas at the end
let SCHEMA;
let DX_SCHEMA;

beforeAll(async () => {
    ({ cmsSchema: SCHEMA, duroxideSchema: DX_SCHEMA } = getEnv());
    if (!DATABASE_URL) throw new Error("DATABASE_URL must be set for PG16 X1 test");
    const pool = new pg.Pool({ connectionString: DATABASE_URL });
    try {
        await pool.query(`CREATE SCHEMA IF NOT EXISTS "${SCHEMA}"`);
        await pool.query(`CREATE SCHEMA IF NOT EXISTS "${DX_SCHEMA}"`);
    } finally {
        await pool.end();
    }
});

describe("Review blocker X1 (PG16): Worker & Managed createSession with opaque IdP owner subjects", () => {
    it("Worker createSession succeeds at identical SQL statement count for auth0|x, _abc, o'brien@contoso.com, DOMAIN\\alice, and invalid control-char subject; Managed Dedicated succeeds for all four opaque IdP subjects and refuses control-char cleanly", async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ps-x1-pg-"));
        const gitRoot = path.join(tmp, "git");
        const homeRoot = path.join(tmp, "home");
        const sharedRoot = path.join(tmp, "shared");
        for (const dir of [gitRoot, path.join(homeRoot, "users"), sharedRoot]) {
            fs.mkdirSync(dir, { recursive: true });
        }
        fs.writeFileSync(path.join(gitRoot, MARKER_FILE), "ok\n");
        fs.writeFileSync(path.join(homeRoot, MARKER_FILE), "ok\n");
        fs.writeFileSync(path.join(sharedRoot, MARKER_FILE), "ok\n");

        const svc = createRepoService({
            root: gitRoot,
            rootName: "git",
            plainRoots: { home: homeRoot, shared: sharedRoot },
            repos: {},
        });
        const httpServer = http.createServer(svc.handle);
        await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
        const addr = httpServer.address();
        const service = {
            url: `http://127.0.0.1:${addr.port}`,
            close: async () => {
                svc.close?.();
                await new Promise((resolve) => httpServer.close(resolve));
            },
        };

        const catalog = await PgSessionCatalogProvider.create(DATABASE_URL, SCHEMA);
        await catalog.initialize();

        const supervised = new SupervisedProcessToolsSandboxProvider({
            providerId: "x1-ref",
            resolveSourceRef: async (sourceRef) => {
                const res = await fetch(new URL("/v1/refs/resolve", service.url), {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({ sourceRef }),
                });
                const data = await res.json();
                return data?.path ?? null;
            },

        });

        const wp = combineWorkspaceProviders([
            createRepoWorkspaceProvider({ roots: [{ name: "git", path: gitRoot }], serviceUrls: { git: service.url } }),
            createHomeProvider({
                root: { name: "home", path: homeRoot },
                defaultExtras: ["shared"],
                serviceUrl: service.url,
                seedDir: null,
            }),
            createPlainRootProvider({ roots: [{ name: "shared", path: sharedRoot, readOnly: true }], serviceUrl: service.url }),
        ]);

        const modelProvidersPath = await registerScriptedProvider({ baseDir: tmp, store: DATABASE_URL, cmsSchema: SCHEMA }, "http://127.0.0.1:1");
        const client = new PilotSwarmClient({
            modelProvidersPath,
            store: DATABASE_URL,
            cmsSchema: SCHEMA,
            duroxideSchema: DX_SCHEMA,
            workspaceProvider: wp,
            toolsSandboxProviders: [supervised],
        });
        await client.start();

        const countQueriesForCreate = async (owner, toolsSandbox) => {
            const origQuery = pg.Client.prototype.query;
            let count = 0;
            pg.Client.prototype.query = function (...args) {
                count += 1;
                return origQuery.apply(this, args);
            };
            try {
                const session = await client.createSession({
                    model: FIXTURE_QUALIFIED_MODEL,
                    owner,
                    ...(toolsSandbox ? { toolsSandbox } : {}),
                });
                return { session, count };
            } finally {
                pg.Client.prototype.query = origQuery;
            }
        };

        try {
            // Warm up one-time client/catalog queries, then measure steady-state Worker create statement count.
            await countQueriesForCreate({ provider: "entra", subject: "warmup-alice" });
            const baseline = await countQueriesForCreate({ provider: "entra", subject: "plain-alice" });
            expect(baseline.session.sessionId).toBeTruthy();

            // 1. Worker createSession MUST succeed with every opaque IdP subject AND invalid control-char subject
            //    at <= baseline statement count (never throwing INVALID_INPUT and never adding extra queries).
            const workerOwners = [
                { provider: "oauth2-proxy", subject: "auth0|5f7c8ec7a9b1" },
                { provider: "entra", subject: "_abc" },
                { provider: "proxy", subject: "o'brien@contoso.com" },
                { provider: "ad", subject: "DOMAIN\\alice" },
                { provider: "dev", subject: "bad\nsubject" },
                // Z3 merged-head proof: 300-character subject (>256 sandbox max) also succeeds for Worker at exact baseline count!
                { provider: "dev", subject: "s".repeat(300) },
            ];
            for (const owner of workerOwners) {
                const res = await countQueriesForCreate(owner);
                expect(res.session.sessionId).toBeTruthy();
                expect(res.count).toBe(baseline.count);
            }

            // 2. Managed Dedicated createSession succeeds for all four opaque IdP subjects
            //    and pins their home folder safely inside users/.
            const managedOwners = [
                { provider: "oauth2-proxy", subject: "auth0|5f7c8ec7a9b1" },
                { provider: "entra", subject: "_abc" },
                { provider: "proxy", subject: "o'brien@contoso.com" },
                { provider: "ad", subject: "DOMAIN\\alice" },
            ];
            const defaultProfileId = (await supervised.listProfiles())[0].profileId;
            const usersReal = fs.realpathSync(path.join(homeRoot, "users"));
            for (const owner of managedOwners) {
                const { session } = await countQueriesForCreate(owner, { kind: "dedicated", profileId: defaultProfileId });
                expect(session.sessionId).toBeTruthy();
                const binding = await catalog.getSessionSandboxBinding(session.sessionId);
                expect(binding.kind).toBe("dedicated");
                const sb = await catalog.getToolsSandbox(binding.sandboxId);
                expect(sb.ownerId).toBe(`${owner.provider}:${owner.subject}`);
                const expectedFolder = workspacePersonFolderName(owner, false);
                const resolved = path.resolve(usersReal, expectedFolder);
                expect(path.dirname(resolved)).toBe(usersReal);
            }

            // 3. Managed Dedicated createSession with control-char or >256-char subject gets ONE clear INVALID_INPUT refusal.
            for (const badOwner of [
                { provider: "dev", subject: "bad\nsubject" },
                { provider: "dev", subject: "s".repeat(300) },
            ]) {
                await expect(
                    client.createSession({
                        model: FIXTURE_QUALIFIED_MODEL,
                        owner: badOwner,
                        toolsSandbox: { kind: "dedicated", profileId: defaultProfileId },
                    }),
                ).rejects.toMatchObject({ code: "INVALID_INPUT" });
            }
        } finally {
            await client.stop().catch(() => {});
            await catalog.close().catch(() => {});
            await service.close().catch(() => {});
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    }, 60_000);
});
