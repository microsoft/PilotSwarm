/**
 * startServer with the sandbox provider and the admin contribution of a host: PostgreSQL 16, HTTP, and a provider with real processes.
 *
 * Run:
 *   npm exec --workspace=packages/sdk -- vitest run test/local/tools-sandbox-start-server.test.js
 */

import "../helpers/tools-sandbox-on.js";
import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { useSuiteEnv } from "../helpers/local-env.js";
import { createCatalog } from "../helpers/cms-helpers.js";
import { SupervisedProcessToolsSandboxProvider } from "../helpers/supervised-process-tools-sandbox.mjs";
import { startServer } from "../../../app/web/server.js";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 120_000;

async function seedOfflineModelProvider(env) {
    const modelProvidersPath = path.join(env.baseDir, `model-providers-sup-${randomUUID().slice(0, 8)}.json`);
    fs.writeFileSync(modelProvidersPath, JSON.stringify({
        providers: [{
            id: "fixture-openai-type",
            type: "openai",
            baseUrl: "https://fixture.local/v1",
            models: [{ name: "fixture-model" }],
        }],
    }));
    const catalog = await createCatalog(env);
    try {
        await catalog.providers.createProvider({
            name: "fixture-provider",
            typeId: "fixture-openai-type",
            class: "shared",
            secretRef: { apiKey: "fixture-key" },
        }, null, true).catch(() => {});
        await catalog.providers.setClusterDefault({
            provider: "fixture-provider",
            model: "fixture-provider:fixture-model",
            reasoning: null,
            context: null,
        }, true);
    } finally {
        await catalog.close();
    }
    return modelProvidersPath;
}

describe("startServer with sandboxes (PG16 + HTTP)", () => {
    it("startServer composes trusted host providers and AdminContributions end-to-end", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const modelProvidersPath = await seedOfflineModelProvider(env);
        const provider = new SupervisedProcessToolsSandboxProvider({ id: "supervised-r3m9" });
        const adminContribution = {
            id: "startserver-ops",
            view: {
                sectionId: "startserver-ops",
                parentSection: "sandboxes",
                title: "StartServer Host Ops",
                tables: [{
                    id: "targets",
                    title: "Targets",
                    listOperation: "listStartServerTargets",
                    rowKey: "name",
                    columns: [{ key: "name", label: "Name", kind: "text" }],
                    rowActions: [],
                }],
                actions: [],
            },
            operations: [{
                name: "listStartServerTargets",
                method: "GET",
                path: "/targets",
                summary: "List host targets",
                access: "fleet:admin",
                mutates: false,
                inputSchema: { type: "object", properties: {} },
                outputSchema: {
                    type: "object",
                    properties: { items: { type: "array", items: { type: "object" } } },
                    required: ["items"],
                },
                authorize: async (p) => p.isAdmin === true,
                handler: async () => ({ items: [{ name: "target-a" }] }),
            }],
        };

        const savedEnv = {
            DATABASE_URL: process.env.DATABASE_URL,
            CMS_SCHEMA: process.env.CMS_SCHEMA,
            DUROXIDE_SCHEMA: process.env.DUROXIDE_SCHEMA,
            FACTS_SCHEMA: process.env.FACTS_SCHEMA,
            PS_MODEL_PROVIDERS_PATH: process.env.PS_MODEL_PROVIDERS_PATH,
            PORTAL_MODE: process.env.PORTAL_MODE,
            PORTAL_AUTH_MODE: process.env.PORTAL_AUTH_MODE,
        };
        const startServerModelProvidersPath = path.join(env.baseDir, `startserver-models-${randomUUID().slice(0, 8)}.json`);
        fs.writeFileSync(startServerModelProvidersPath, JSON.stringify({
            defaultModel: "fixture-openai-type:fixture-model",
            providers: [{
                id: "fixture-openai-type",
                type: "openai",
                baseUrl: "https://fixture.local/v1",
                apiKey: "fixture-key",
                models: [{ name: "fixture-model" }],
            }],
        }));
        process.env.DATABASE_URL = env.store;
        process.env.CMS_SCHEMA = env.cmsSchema;
        process.env.DUROXIDE_SCHEMA = env.duroxideSchema;
        process.env.FACTS_SCHEMA = env.factsSchema;
        process.env.PS_MODEL_PROVIDERS_PATH = startServerModelProvidersPath;
        process.env.PORTAL_MODE = "remote";
        process.env.PORTAL_AUTH_MODE = "none";

        let server = null;
        try {
            server = await startServer({
                port: 0,
                host: "127.0.0.1",
                hostExtensions: {
                    toolsSandboxProviders: [provider],
                    adminContributions: [adminContribution],
                },
            });
            const port = server.address().port;
            const baseUrl = `http://127.0.0.1:${port}`;

            const profilesResp = await fetch(`${baseUrl}/api/v1/tools-sandboxes/profiles`);
            expect(profilesResp.status).toBe(200);
            const profilesBody = await profilesResp.json();
            expect(profilesBody.result.profiles.map((p) => p.profileId)).toContain("proc-runtime24");

            const extResp = await fetch(`${baseUrl}/api/v1/admin/extensions/startserver-ops/targets`);
            expect(extResp.status).toBe(200);
            const extBody = await extResp.json();
            expect(extBody.result).toEqual({ items: [{ name: "target-a" }] });

            // Compose a Worker session and a Dedicated managed session side by side through startServer HTTP.
            const workerCreateResp = await fetch(`${baseUrl}/api/v1/sessions`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ model: "fixture-openai-type:fixture-model", toolsSandbox: { kind: "null" } }),
            });
            const workerCreateBody = await workerCreateResp.json();
            expect(workerCreateResp.status, JSON.stringify(workerCreateBody)).toBe(200);
            const workerSessionId = workerCreateBody.result.sessionId;
            const workerReadResp = await fetch(`${baseUrl}/api/v1/sessions/${workerSessionId}`);
            expect(workerReadResp.status).toBe(200);
            const workerView = (await workerReadResp.json()).result;
            expect(workerView.toolsSandbox?.kind).toBe("null");

            const managedCreateResp = await fetch(`${baseUrl}/api/v1/sessions`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ model: "fixture-openai-type:fixture-model", toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" } }),
            });
            const managedCreateBody = await managedCreateResp.json();
            expect(managedCreateResp.status, JSON.stringify(managedCreateBody)).toBe(200);
            const managedSessionId = managedCreateBody.result.sessionId;
            const managedReadResp = await fetch(`${baseUrl}/api/v1/sessions/${managedSessionId}`);
            expect(managedReadResp.status).toBe(200);
            const managedView = (await managedReadResp.json()).result;
            expect(managedView.toolsSandbox?.kind).toBe("dedicated");
            expect(managedView.toolsSandbox?.profileId).toBe("proc-runtime24");
        } finally {
            if (server?.stopPortal) {
                await server.stopPortal("test-cleanup").catch(() => {});
            } else if (server) {
                await new Promise((done) => server.close(done));
            }
            for (const [k, v] of Object.entries(savedEnv)) {
                if (v === undefined) delete process.env[k];
                else process.env[k] = v;
            }
        }
    });
});
