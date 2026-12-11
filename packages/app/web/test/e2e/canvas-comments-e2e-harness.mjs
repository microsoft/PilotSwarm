// The real stack for the canvas comment end-to-end tests: PostgreSQL, a real
// PilotSwarm worker and client, the real portal server (startServer, dev
// sign-in, /api/v1, sockets, the canvas relay) and a scripted model in place
// of the LLM. The agent's turns call the real tools (draw_canvas,
// canvas_comment) from a script the test writes; nothing in the comment path
// is faked.
//
// Needs PostgreSQL. PS_E2E_DATABASE_URL (or a local DATABASE_URL) names it;
// the default is the local test database of the SDK suites. The harness fails
// with the reason when the database is not reachable.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import pg from "pg";
import { PgSessionCatalogProvider, PilotSwarmClient, PilotSwarmWorker, defineTool } from "pilotswarm-sdk";
import { startScriptedModel } from "../../../../sdk/test/helpers/scripted-model.mjs";
import { assertFreshBundle } from "./stub-server.mjs";

const DEFAULT_DATABASE_URL = "postgresql://postgres:postgres@localhost:5432/pilotswarm";
export const PROVIDER_TYPE = "e2e-scripted-type";
export const PROVIDER = "e2e-scripted";
export const MODEL = "e2e-model";
export const QUALIFIED_MODEL = `${PROVIDER}:${MODEL}`;

export const PERSONAS = {
    ada: { provider: "dev", subject: "ada", email: "ada@dev.local", displayName: "Ada Admin", role: "admin" },
    alice: { provider: "dev", subject: "alice", email: "alice@dev.local", displayName: "Alice Anderson", role: "user" },
    bob: { provider: "dev", subject: "bob", email: "bob@dev.local", displayName: "Bob Baker", role: "user" },
    carol: { provider: "dev", subject: "carol", email: "carol@dev.local", displayName: "Carol Chen", role: "user" },
};

/** A persona as a stored principal (no role). */
export function principal(id) {
    const { role: _role, ...rest } = PERSONAS[id];
    return rest;
}

function databaseUrl() {
    if (process.env.PS_E2E_DATABASE_URL) return process.env.PS_E2E_DATABASE_URL;
    const configured = process.env.DATABASE_URL;
    if (configured && /@(localhost|127\.0\.0\.1)(:\d+)?\//i.test(configured)) return configured;
    return DEFAULT_DATABASE_URL;
}

async function assertDatabase(url) {
    const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 4000 });
    try {
        await client.connect();
        await client.query("SELECT 1");
    } catch (error) {
        const safe = url.replace(/\/\/([^:/@]+):[^@]*@/, "//$1:***@");
        throw new Error(`The canvas comment end-to-end tests need PostgreSQL. It is not reachable at ${safe} (${error.message}). `
            + "Start one (docker run --rm -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=pilotswarm -p 5432:5432 postgres:16) or set PS_E2E_DATABASE_URL.");
    } finally {
        await client.end().catch(() => {});
    }
}

/** A gate the agent's turn waits in, released by the test. */
export function blockingTool() {
    let started = null;
    let released = null;
    let arm = () => {
        let s; let r;
        started = new Promise((resolve) => { s = resolve; });
        released = new Promise((resolve) => { r = resolve; });
        return { s, r };
    };
    let gate = arm();
    return {
        get started() { return started; },
        release() { gate.r(); },
        rearm() { gate = arm(); },
        tool: defineTool("e2e_block", {
            description: "Wait until the test releases this step.",
            parameters: { type: "object", properties: {} },
            handler: async () => { gate.s(); await released; return "released"; },
        }),
    };
}

const ENV_KEYS = /^(PS_MODEL_PROVIDERS_PATH$|PORTAL_|AUTHZ_|SESSIONS_|TLS_|PILOTSWARM_|DATABASE_URL$|WORKERS$|ARTIFACT_DIR$|SESSION_STATE_DIR$|KUBERNETES_)/;

/**
 * Start the stack. `respond(body, position)` answers the session turns.
 * Returns { base, catalog, client, worker, model, block, newSession, stop }.
 */
export async function startStack({ respond }) {
    // The real server serves the built bundle: a stale dist would test the previous build.
    assertFreshBundle();
    const store = databaseUrl();
    await assertDatabase(store);
    const runId = randomBytes(4).toString("hex");
    const schema = (kind) => `ps_e2e_cmt_${kind}_${runId}`;
    const duroxideSchema = schema("duroxide");
    const cmsSchema = schema("cms");
    const factsSchema = schema("facts");
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), `ps-e2e-cmt-${runId}-`));
    const sessionStateDir = path.join(baseDir, "session-state");
    fs.mkdirSync(sessionStateDir, { recursive: true });
    const artifactDir = path.join(baseDir, "artifacts");

    const model = await startScriptedModel({ respond });
    const modelProvidersPath = path.join(baseDir, "model-providers.json");
    fs.writeFileSync(modelProvidersPath, JSON.stringify({
        providers: [{ id: PROVIDER_TYPE, type: "openai", baseUrl: model.baseUrl, models: [{ name: MODEL, description: "Scripted test model." }] }],
    }));
    const catalog = await PgSessionCatalogProvider.create(store, cmsSchema);
    await catalog.initialize();
    await catalog.providers.createProvider({ name: PROVIDER, typeId: PROVIDER_TYPE, class: "shared", secretRef: { apiKey: "synthetic" } }, null, true);
    await catalog.providers.setClusterDefault({ provider: PROVIDER, model: QUALIFIED_MODEL, reasoning: null, context: null }, true);

    const block = blockingTool();
    const worker = new PilotSwarmWorker({
        store, duroxideSchema, cmsSchema, factsSchema, sessionStateDir,
        workerNodeId: `e2e-cmt-${runId}`, disableManagementAgents: true, modelProvidersPath,
        logLevel: process.env.DUROXIDE_LOG_LEVEL || "error",
    });
    await worker.start();
    const client = new PilotSwarmClient({
        store, duroxideSchema, cmsSchema, factsSchema, modelProvidersPath,
        ...(worker.sessionPolicy ? { sessionPolicy: worker.sessionPolicy } : {}),
        ...(worker.allowedAgentNames?.length ? { allowedAgentNames: worker.allowedAgentNames } : {}),
    });
    await client.start();

    const savedEnv = { ...process.env };
    for (const key of Object.keys(process.env)) if (ENV_KEYS.test(key)) delete process.env[key];
    Object.assign(process.env, {
        DATABASE_URL: store,
        PILOTSWARM_DUROXIDE_SCHEMA: duroxideSchema,
        PILOTSWARM_CMS_SCHEMA: cmsSchema,
        PILOTSWARM_FACTS_SCHEMA: factsSchema,
        PORTAL_MODE: "remote",
        WORKERS: "0",
        PORTAL_AUTH_PROVIDER: "dev",
        PORTAL_AUTH_DEV_ALLOW: "true",
        PORTAL_AUTH_ALLOW_UNAUTHENTICATED: "false",
        AUTHZ_ENFORCE_OWNERSHIP: "true",
        ARTIFACT_DIR: artifactDir,
        SESSION_STATE_DIR: sessionStateDir,
        PS_MODEL_PROVIDERS_PATH: modelProvidersPath,
    });
    const { startServer } = await import("../../server.js");
    const server = await startServer({ port: 0, host: "127.0.0.1" });
    const base = `http://127.0.0.1:${server.address().port}`;

    /** A session owned by Alice, with Bob as a write sharer and Carol as a read sharer. */
    async function newSession() {
        const config = { model: QUALIFIED_MODEL, owner: principal("alice"), tools: [block.tool] };
        const session = await client.createSession(config);
        worker.setSessionConfig(session.sessionId, config);
        await catalog.grantSessionShare(session.sessionId, principal("bob"), "write");
        await catalog.grantSessionShare(session.sessionId, principal("carol"), "read");
        return session;
    }

    async function stop() {
        block.release();
        try { await server.stopPortal?.(); } catch {}
        process.removeListener("SIGINT", server.stopPortal);
        process.removeListener("SIGTERM", server.stopPortal);
        await client.stop().catch(() => {});
        await worker.stop().catch(() => {});
        await model.close().catch(() => {});
        await catalog.close?.().catch?.(() => {});
        for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
        Object.assign(process.env, savedEnv);
        const admin = new pg.Client({ connectionString: store });
        try {
            await admin.connect();
            for (const s of [duroxideSchema, cmsSchema, factsSchema]) await admin.query(`DROP SCHEMA IF EXISTS "${s}" CASCADE`);
        } catch {} finally { await admin.end().catch(() => {}); }
        fs.rmSync(baseDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }

    return { base, store, catalog, client, worker, model, block, newSession, stop, runId };
}

/** An HTTP caller signed in as a dev persona, from the portal's own origin unless `origin` says otherwise. */
export function apiAs(base, personaId, { origin = base } = {}) {
    return async (method, urlPath, body, extraHeaders = {}) => {
        const headers = { authorization: `Bearer dev:${personaId}`, ...extraHeaders };
        if (origin !== undefined && origin !== false) headers.origin = origin;
        if (body !== undefined) headers["content-type"] = "application/json";
        const response = await fetch(`${base}${urlPath}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
        const text = await response.text();
        let json = null;
        try { json = JSON.parse(text); } catch {}
        return { status: response.status, body: json, text };
    };
}
