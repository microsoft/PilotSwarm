/**
 * W3: a Workflow's coordinating root (createSessionForWorkflow) binds its signed-in owner's owner-bound identity on the
 * real create path: PilotSwarmManagementClient -> PilotSwarmClient.createSession -> PgSessionCatalog -> PostgreSQL, with
 * the package attached and the kickoff queued in Duroxide. No worker and no model run; nothing is faked.
 *
 * - Admitted for its owner, with identityId (a Workflow root takes no identityMode selector), and with an implicit owner-bound default.
 * - Refused with no signed-in owner, when the signed-in caller is not the owner, on the MCP surface, for a restricted
 *   client and when Workflows are off as you. A refused create leaves no session row, no definition, no Duroxide instance
 *   or queued message, and never reaches the package attach.
 * - Restart: a later process reads the stored binding. A Workflow under the root inherits it; with the identity no longer
 *   registered, a child create is refused (IDENTITY_LOOKUP_UNAVAILABLE) and nothing is written: no fallback.
 *
 * Run: npx vitest run test/local/identity-workflow-root.test.js
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { once, on } from "node:events";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { registerScriptedProvider } from "../helpers/scripted-workers.js";
import { makeTestPackageFiles } from "../helpers/workflow-surface-scenario.mjs";
import { registerRunAsMeIdentities } from "../helpers/run-as-me-src.js";
import { PilotSwarmClient, PilotSwarmManagementClient, FilesystemArtifactStore, resolveStorageConfig } from "../../src/index.ts";
import { PgSessionCatalog } from "../../src/cms.ts";
import {
    ambientProvider, declareNoInteractionPolicy, ownerTokenBrokerProvider, registerIdentity, resetIdentityRegistryForTests,
} from "../../src/identity-registry.ts";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 180_000;
const ALICE = Object.freeze({ provider: "test", subject: `alice-${randomUUID()}` });
const BOB = Object.freeze({ provider: "test", subject: `bob-${randomUUID()}` });

/** { default, user }: the ordinary Run-as-me deployment (`userFeatures`: what user declares; none by default). */
function runAsMeRegistry(userFeatures) { resetIdentityRegistryForTests(); registerRunAsMeIdentities(userFeatures ? { userFeatures } : {}); }
/** The owner-bound identity is the default, so an omitted selector resolves to it. */
function ownerBoundDefaultRegistry() {
    resetIdentityRegistryForTests();
    registerIdentity({ id: "user", label: "As Me", provider: ownerTokenBrokerProvider(), default: true,
        policy: { ownerBound: true, sharing: "private", canBind: principal => Boolean(principal?.provider && principal?.subject) } });
    registerIdentity({ id: "cluster", label: "As Cluster", provider: ambientProvider(), policy: { sharing: "allowed" } });
    declareNoInteractionPolicy();
}
/** A later process that no longer registers user. */
function defaultOnlyRegistry() { resetIdentityRegistryForTests(); }

beforeAll(() => runAsMeRegistry());
afterAll(() => { resetIdentityRegistryForTests(); });

async function caught(call) {
    try { await call(); return null; } catch (error) { return error; }
}

async function withFixtureResources(run) {
    await using resources = new AsyncDisposableStack();
    return await run(resources);
}

async function harness(env, sdk = { PilotSwarmClient, PilotSwarmManagementClient, FilesystemArtifactStore, PgSessionCatalog },
    prepareModel = registerScriptedProvider) {
    return withFixtureResources(async resources => {
        const artifactDir = resources.adopt(fs.mkdtempSync(path.join(os.tmpdir(), "ps-w3-artifacts-")),
            dir => fs.rmSync(dir, { recursive: true, force: true }));
        // No worker runs, so the model is never called; the provider only names a model for the create.
        const modelProvidersPath = await prepareModel(env, "http://127.0.0.1:9");
        const common = { store: env.store, duroxideSchema: env.duroxideSchema, cmsSchema: env.cmsSchema, factsSchema: env.factsSchema, modelProvidersPath };
        const client = resources.adopt(new sdk.PilotSwarmClient(common), handle => handle.stop());
        await client.start();
        const mgmt = resources.adopt(new sdk.PilotSwarmManagementClient({
            ...common, artifactStore: new sdk.FilesystemArtifactStore(artifactDir), workflowCommands: {},
        }), handle => handle.stop());
        await mgmt.start();
        const attaches = [];
        const attach = mgmt.attachSessionWorkflowPackage.bind(mgmt);
        mgmt.attachSessionWorkflowPackage = async (sessionId, ...rest) => { attaches.push(sessionId); return attach(sessionId, ...rest); };
        const catalog = resources.adopt(await sdk.PgSessionCatalog.create(env.store, env.cmsSchema), handle => handle.close());
        await catalog.initialize();
        const db = resources.adopt(new pg.Client({ connectionString: env.store }), handle => handle.end());
        await db.connect();
        const count = async sql => Number((await db.query(sql)).rows[0].n);
        const definitionTables = (await db.query(
            `SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_name LIKE '%definition%'`, [env.cmsSchema])).rows
            .map(r => r.table_name);
        const counts = async () => ({
            sessions: await count(`SELECT count(*) AS n FROM "${env.cmsSchema}".sessions`),
            definitions: (await Promise.all(definitionTables.map(t => count(`SELECT count(*) AS n FROM "${env.cmsSchema}"."${t}"`)))).reduce((a, b) => a + b, 0),
            instances: await count(`SELECT count(*) AS n FROM "${env.duroxideSchema}".instances`),
            queued: await count(`SELECT count(*) AS n FROM "${env.duroxideSchema}".orchestrator_queue`),
            attaches: attaches.length,
        });
        const instanceOf = async sessionId => await count(`SELECT count(*) AS n FROM "${env.duroxideSchema}".instances WHERE instance_id = 'session-${sessionId}'`)
            + await count(`SELECT count(*) AS n FROM "${env.duroxideSchema}".orchestrator_queue WHERE instance_id = 'session-${sessionId}'`);
        const pkgName = `w3pkg${randomUUID().slice(0, 8)}`;
        const wfName = "echo";
        await mgmt.uploadAgentPackage(makeTestPackageFiles(pkgName, wfName), "shared", null, true);
        resources.defer(() => mgmt.deleteAgentPackage(pkgName, null, true, { scope: "shared" }));
        const ref = `${pkgName}/${wfName}`;
        // Transfer the already registered disposers only after setup completed.
        const owned = resources.move();
        const close = () => owned.disposeAsync();
        return { client, mgmt, catalog, db, artifactDir, counts, instanceOf, ref, close, common };
    });
}

async function expectAdmittedAsOwner(h, created, owner) {
    expect(await h.catalog.getSessionIdentity(created.sessionId)).toMatchObject({
        mode: "user", identity: "user", provider: owner.provider, subject: owner.subject, rootSessionId: created.sessionId });
    const row = await h.catalog.getSession(created.sessionId);
    expect(row?.visibility).toBe("private");
    expect({ provider: row?.owner?.provider, subject: row?.owner?.subject }).toEqual(owner);
    expect((await h.mgmt.readSessionWorkflowCard(created.sessionId, { name: h.ref }))?.attached).toBe(true);
    expect(await h.instanceOf(created.sessionId), "the kickoff is queued for the session").toBeGreaterThan(0);
}

describe("W3: a Workflow's coordinating root runs as its signed-in owner", () => {
    it("is admitted for its owner and refused otherwise; a refused create makes no session, attaches no package and queues no kickoff",
        { timeout: TIMEOUT }, async () => {
            const env = getEnv();
            const h = await harness(env);
            try {
                runAsMeRegistry();
                for (const selector of [{ identityId: "user" }]) {
                    const created = await h.mgmt.createSessionForWorkflow(h.ref, { client: h.client, owner: ALICE, ...selector });
                    await expectAdmittedAsOwner(h, created, ALICE);
                }

                const refusals = [
                    // The deployment's bind rule needs a signed-in person, so the registry refuses before the owner check.
                    ["no signed-in owner", { identityId: "user" }, "IDENTITY_NOT_BINDABLE"],
                    ["the signed-in caller is not the owner", { identityId: "user", owner: ALICE, principal: { ...BOB } }, "IDENTITY_OWNER_MISMATCH"], // START-ID: caller = principal = owner (403)
                    ["an authenticated MCP request", { identityId: "user", owner: ALICE, identityBindContext: { surface: "mcp", route: "workflow" } }, "IDENTITY_NOT_BINDABLE"],
                    ["a restricted client", { identityId: "user", owner: ALICE, identityBindContext: { surface: "portal", route: "workflow", restrictedClient: true } }, "IDENTITY_NOT_BINDABLE"],
                ];
                for (const [label, options, code] of refusals) {
                    const before = await h.counts();
                    const error = await caught(() => h.mgmt.createSessionForWorkflow(h.ref, { client: h.client, ...options }));
                    expect(error?.code, label).toBe(code);
                    expect(await h.counts(), `${label}: nothing was created, attached or queued`).toEqual(before);
                }

                // The owner-bound identity declares no Workflows (policy.features.workflows false).
                runAsMeRegistry({ workflows: false });
                try {
                    const before = await h.counts();
                    const error = await caught(() => h.mgmt.createSessionForWorkflow(h.ref, { client: h.client, owner: ALICE, identityId: "user" }));
                    expect(error?.code).toBe("IDENTITY_SESSION_DENIED");
                    expect(error?.message).toMatch(/does not run Workflows with this identity/);
                    expect(await h.counts(), "Workflows off as you: nothing was created, attached or queued").toEqual(before);
                } finally {
                    runAsMeRegistry();
                }

                ownerBoundDefaultRegistry();
                const implicit = await h.mgmt.createSessionForWorkflow(h.ref, { client: h.client, owner: ALICE });
                await expectAdmittedAsOwner(h, implicit, ALICE);
                const before = await h.counts();
                const nobody = await caught(() => h.mgmt.createSessionForWorkflow(h.ref, { client: h.client }));
                expect(nobody?.code, "an implicit owner-bound default with no owner is refused, not downgraded").toBe("IDENTITY_NOT_BINDABLE");
                expect(await h.counts()).toEqual(before);
            } finally {
                runAsMeRegistry();
                await h.close();
            }
        });

    it("keeps the stored binding across a restart: a Workflow under the root inherits it, and with the identity gone nothing falls back",
        { timeout: TIMEOUT }, async () => {
            const env = getEnv();
            runAsMeRegistry();
            const first = await harness(env);
            let rootId;
            try {
                rootId = (await first.mgmt.createSessionForWorkflow(first.ref, { client: first.client, owner: ALICE, identityId: "user" })).sessionId;
            } finally {
                await first.close();
            }

            // A later process with the same deployment: the stored binding is read, not chosen again.
            runAsMeRegistry();
            const catalog = await PgSessionCatalog.create(env.store, env.cmsSchema);
            await catalog.initialize();
            try {
                expect(await catalog.getSessionIdentity(rootId)).toMatchObject({ mode: "user", identity: "user", subject: ALICE.subject });
                const workflowId = randomUUID();
                expect(await catalog.createWorkflowSession(workflowId, { parentSessionId: rootId, owner: ALICE,
                    creationConfig: { workflow: { requestSha256: "w3-restart" } } })).toEqual({ created: true });
                expect(await catalog.getSessionIdentity(workflowId)).toMatchObject({ mode: "user", identity: "user", subject: ALICE.subject, rootSessionId: rootId });

                // A later process whose deployment no longer registers user: a child of the stored root is refused, never rebound.
                defaultOnlyRegistry();
                const client = new PilotSwarmClient({ store: env.store, duroxideSchema: env.duroxideSchema, cmsSchema: env.cmsSchema, factsSchema: env.factsSchema });
                await client.start();
                try {
                    const childId = randomUUID();
                    const error = await caught(() => client.createSession({ sessionId: childId, parentSessionId: rootId, owner: ALICE,
                        identityAccess: { owner: { provider: ALICE.provider, subject: ALICE.subject } } }));
                    expect(error?.code).toBe("IDENTITY_LOOKUP_UNAVAILABLE");
                    expect(await catalog.getSession(childId)).toBeNull();
                } finally {
                    await client.stop().catch(() => {});
                }
            } finally {
                runAsMeRegistry();
                await catalog.close?.().catch(() => {});
            }
        });
});

async function selectorIngress(h, env, cleanup) {
    const [{ default: express }, { PortalRuntime }, { createApiRouter }, { installJsonBodyLimits },
        { createMcpServer }, { guardStdin }, { StdioServerTransport }] = await Promise.all([
        import("express"), import("../../../app/web/runtime.js"), import("../../../app/web/api/router.js"),
        import("../../../app/web/server.js"), import("../../../app/mcp/dist/src/server.js"),
        import("../../../app/mcp/dist/src/raw-input.js"), import("@modelcontextprotocol/sdk/server/stdio.js"),
    ]);
    const runtime = new PortalRuntime({ store: env.store, mode: "remote" });
    // The suite owns the already started clients. Do not start the portal's own transport or a worker.
    runtime.transport.client = h.client;
    runtime.transport.mgmt = h.mgmt;
    runtime.started = true;
    const app = express();
    installJsonBodyLimits(app);
    app.use("/api/v1", createApiRouter({ runtime, requireAuth(req, _res, next) {
        req.auth = { principal: ALICE, authorization: { allowed: true, role: "user" } };
        next();
    } }));
    let listened = false;
    const http = cleanup.adopt(createServer(app), server => new Promise((resolve, reject) => {
        server.close(error => error && (listened || error.code !== "ERR_SERVER_NOT_RUNNING") ? reject(error) : resolve());
    }));
    http.listen(0, "127.0.0.1");
    await once(http, "listening");
    listened = true;
    const post = async (route, args) => {
        const reply = await fetch(`http://127.0.0.1:${http.address().port}/api/v1/sessions${route}`, {
            method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(args),
            signal: AbortSignal.timeout(15_000),
        });
        return { status: reply.status, body: await reply.json() };
    };

    const stdin = cleanup.adopt(new PassThrough(), stream => stream.destroy());
    const stdout = cleanup.adopt(new PassThrough(), stream => stream.destroy());
    const guarded = cleanup.adopt(guardStdin(stdin, stdout), stream => stream.destroy());
    const reader = cleanup.adopt(createInterface({ input: stdout }), lines => lines.close());
    const server = createMcpServer({ client: h.client, mgmt: h.mgmt, webMode: false, transport: "stdio",
        admin: false, role: "user", agentMgmt: "off", workflowCommands: false, skills: [], systemAgentIds: new Set() });
    cleanup.defer(() => server.close());
    await server.connect(new StdioServerTransport(guarded, stdout));
    let nextId = 0;
    const rpc = async (method, params) => {
        const id = ++nextId;
        const replies = on(reader, "line", { signal: AbortSignal.timeout(15_000), close: ["close"] });
        try {
            stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
            for await (const [line] of replies) {
                const msg = JSON.parse(line);
                if (msg.id === undefined) continue;
                expect(msg.id).toBe(id);
                expect(msg).not.toHaveProperty("error");
                return msg.result;
            }
            throw new Error("MCP transport closed before replying");
        } finally { await replies.return(); }
    };
    const init = await rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {},
        clientInfo: { name: "selector-fixture", version: "1" } });
    expect(init.protocolVersion).toBeTruthy();
    stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    const mcp = async args => {
        const reply = await rpc("tools/call", { name: "create_session", arguments: args });
        return { isError: reply.isError === true, body: JSON.parse(reply.content[0].text) };
    };
    return { post, mcp };
}

it("only omission defaults across SDK, REST and guarded MCP; invalid selectors never reach a writer or queue",
    { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const store = new URL(env.store);
        const { runtime, duroxide: queueStore } = resolveStorageConfig({ options: { store: env.store } });
        // Validate the destination local-env actually selected, including its ordinary loopback fallback.
        if (!["postgres:", "postgresql:"].includes(store.protocol)
            || !["127.0.0.1", "localhost", "[::1]"].includes(store.hostname)
            || ["host", "hostaddr", "service", "options"].some(k => store.searchParams.has(k))
            || runtime.provider !== "postgres" || queueStore.provider !== "postgres" || runtime.useManagedIdentity
            || runtime.graph?.enabled || [runtime.url, queueStore.url, runtime.sessionCatalogUrl, runtime.factStoreUrl]
                .some(url => url !== undefined && url !== env.store)
            || [process.env.HORIZON_DATABASE_URL, process.env.PILOTSWARM_CMS_FACTS_DATABASE_URL,
                process.env.AZURE_STORAGE_ACCOUNT_URL, process.env.AZURE_STORAGE_CONNECTION_STRING].some(Boolean)) {
            throw new Error("Selector integration requires an isolated loopback PostgreSQL fixture and local artifact storage");
        }
        // Web and MCP consume the built SDK; use that same registry, writer, management client and catalog in this case.
        const sdk = await import("pilotswarm-sdk");
        const registry = await import("../../dist/identity-registry.js");
        expect(sdk.identityRegistry).toBe(registry.identityRegistry);
        return withFixtureResources(async cleanup => {
            registry.resetIdentityRegistryForTests();
            cleanup.defer(() => registry.resetIdentityRegistryForTests());
            for (const id of ["cluster", "default"]) sdk.registerIdentity({ id, label: id, provider: sdk.ambientProvider(),
                default: id === "cluster", policy: { sharing: "allowed" } });
            sdk.declareNoInteractionPolicy();
            sdk.sealIdentityRegistry({ env: {} });
            const h = await harness(env, sdk);
            cleanup.defer(h.close);
            const previousArtifactDir = process.env.ARTIFACT_DIR;
            process.env.ARTIFACT_DIR = h.artifactDir;
            cleanup.defer(() => {
                if (previousArtifactDir === undefined) delete process.env.ARTIFACT_DIR;
                else process.env.ARTIFACT_DIR = previousArtifactDir;
            });
            const { post, mcp } = await selectorIngress(h, env, cleanup);
            const cms = `"${env.cmsSchema}"`, queue = `"${env.duroxideSchema}"`;
            await h.db.query("SET default_transaction_read_only = on");
            const tables = [`${cms}.sessions`, `${cms}.session_owners`, `${cms}.workflow_definitions`,
                `${cms}.session_workflow_definitions`, `${cms}.session_workflow_revisions`, `${cms}.session_workflow_operations`,
                `${queue}.instances`, `${queue}.orchestrator_queue`];
            const snapshot = async () => (await h.db.query(`SELECT ${tables.map((table, i) =>
                `ARRAY(SELECT md5(to_jsonb(t)::text) FROM ${table} t ORDER BY 1) AS t${i}`).join(", ")}`)).rows[0];
            const queueRows = async instance => (await h.db.query(
                `SELECT to_jsonb(q)::text AS item FROM ${queue}.orchestrator_queue q WHERE instance_id = $1 ORDER BY 1`,
                [instance])).rows.map(r => r.item);
            const observe = (target, method) => {
                const spy = vi.spyOn(target, method);
                cleanup.defer(() => spy.mockRestore());
                return spy;
            };
            const duroxide = h.client._getDuroxideClient();
            const create = observe(h.client._getCatalog(), "createSession"), attach = observe(h.mgmt, "attachSessionWorkflowPackage");
            const start = observe(duroxide, "startOrchestrationVersioned");
            const original = duroxide.enqueueEvent, enqueue = observe(duroxide, "enqueueEvent");
            // Start also queues a record. Isolate the durable delta caused by the actual messages enqueue.
            const queued = new Map();
            enqueue.mockImplementation(async function (...args) {
                const before = await queueRows(args[0]);
                const result = await original.apply(this, args);
                const after = await queueRows(args[0]);
                queued.set(args[0], after.filter(row => !before.includes(row)));
                return result;
            });
            const calls = () => [create, attach, start, enqueue].map(spy => spy.mock.calls.length);
            const queuedPrompt = async (sessionId, prompt, workflow = false) => {
                const instance = `session-${sessionId}`;
                expect(start.mock.calls.filter(([id]) => id === instance)).toHaveLength(1);
                const messages = enqueue.mock.calls.filter(([id, name]) => id === instance && name === "messages");
                expect(messages).toHaveLength(1);
                const payload = JSON.parse(messages[0][2]);
                if (workflow) expect(payload).toMatchObject({ bootstrap: true, sender: { kind: "system", display: `${h.ref} kickoff` } });
                expect(payload.prompt).toContain(prompt);
                const workItem = row => JSON.parse(JSON.parse(row).work_item);
                const persisted = await queueRows(instance);
                expect(persisted.map(workItem).filter(item => item.StartOrchestration))
                    .toMatchObject([{ StartOrchestration: { instance } }]);
                const added = queued.get(instance);
                // Duroxide JSON-encodes the event data, even when the caller supplies a string.
                expect(added?.map(workItem)).toEqual([
                    { QueueMessage: { instance, name: "messages", data: JSON.stringify(messages[0][2]) } },
                ]);
                expect(persisted).toEqual(expect.arrayContaining(added));
            };
            const seen = new Set();
            const stored = async (id, identity, owner) => {
                expect(typeof id).toBe("string");
                expect(seen.has(id)).toBe(false);
                seen.add(id);
                expect(create.mock.calls.filter(([made]) => made === id)).toHaveLength(1);
                expect((await h.db.query(`SELECT s.identity, s.identity_binding, COALESCE(s.root_session_id, s.session_id) AS root_session_id, s.parent_session_id,
                    so.session_id AS owned, u.provider, u.subject FROM ${cms}.sessions s
                    LEFT JOIN ${cms}.session_owners so ON so.session_id = s.session_id
                    LEFT JOIN ${cms}.users u ON u.user_id = so.user_id WHERE s.session_id = $1`, [id])).rows).toEqual([{
                    identity, identity_binding: "ambient", root_session_id: id, parent_session_id: null,
                    owned: owner ? id : null, provider: owner?.provider ?? null, subject: owner?.subject ?? null,
                }]);
            };
            const refused = {
                malformed: { code: "IDENTITY_SELECTOR_INVALID", error: "Invalid identity selector.", fix: "Supply a nonempty logical name in identity." },
                mixed: { code: "IDENTITY_SELECTOR_CONFLICT", error: "Multiple identity selectors were supplied.", fix: "Send identity alone." },
                retired: { code: "IDENTITY_SELECTOR_INVALID", error: "identityMode is not supported.", fix: "Send identity instead." },
                ordinary: { code: "IDENTITY_SELECTOR_INVALID", error: "The identity selector is not accepted on this operation.", fix: "Use the named create operation with identity." },
            };
            const noEffects = async (label, run) => {
                const before = await snapshot(), prior = calls();
                await run();
                expect(calls(), `${label}: create/attach/start/enqueue`).toEqual(prior);
                expect(await snapshot(), `${label}: committed state`).toEqual(before);
            };
            for (const surface of ["sdk", "web", "mcp"]) {
                for (const explicit of [false, true]) {
                    const args = explicit ? { identity: "default" } : {}, bound = explicit ? "default" : "cluster";
                    if (surface === "sdk") {
                        const session = await h.client.createSession({ owner: ALICE, ...args });
                        await stored(session.sessionId, bound, ALICE);
                    } else if (surface === "web") {
                        const { status, body } = await post(explicit ? "/with-identity" : "", args);
                        expect(status).toBe(200);
                        if (explicit) expect(body.result.identityId).toBe(bound);
                        await stored(body.result.sessionId, bound, ALICE);
                    } else {
                        const prompt = `selector-${randomUUID()}`;
                        const { isError, body } = await mcp({ ...args, ...(explicit ? { prompt } : {}) });
                        expect(isError).toBe(false);
                        await stored(body.session_id, bound, null);
                        if (explicit) {
                            expect(body.prompt_sent).toBe(true);
                            await queuedPrompt(body.session_id, prompt);
                        }
                    }
                }
                const legacy = surface === "mcp" ? "identity_id" : "identityId";
                const mode = surface === "mcp" ? "identity_mode" : "identityMode";
                for (const [kind, args] of [["malformed", { identity: null }], ["mixed", { identity: "default", [legacy]: "default" }],
                    ["retired", { [mode]: "default", [legacy]: "default" }]]) {
                    await noEffects(`${surface} ${kind}`, async () => {
                        if (surface === "sdk") {
                            const err = await caught(() => h.client.createSession({ owner: ALICE, ...args }));
                            expect(err).toMatchObject({ status: 400, code: refused[kind].code, message: refused[kind].error, fix: refused[kind].fix });
                            expect(err).not.toHaveProperty("sessionId");
                        } else if (surface === "web") {
                            expect(await post("/with-identity", args)).toEqual({ status: 400, body: { ok: false, ...refused[kind] } });
                        } else {
                            expect(await mcp({ ...args, prompt: `must-not-queue-${randomUUID()}` })).toEqual({ isError: true, body: refused[kind] });
                        }
                    });
                }
            }
            await noEffects("ordinary REST operation", async () => {
                expect(await post("", { identity: "default" })).toEqual({ status: 400, body: { ok: false, ...refused.ordinary } });
            });
            const workflow = "/for-workflow/with-identity";
            await noEffects("named REST Workflow", async () => {
                expect(await post(workflow, { ref: h.ref, identity: "default", identityId: "default" }))
                    .toEqual({ status: 400, body: { ok: false, ...refused.mixed } });
            });
            const { status, body } = await post(workflow, { ref: h.ref, identity: "default" });
            expect(status).toBe(200);
            const { sessionId } = body.result;
            expect(body.result).toMatchObject({ identityId: "default", workflowRef: h.ref });
            await stored(sessionId, "default", ALICE);
            expect(attach.mock.calls.filter(([id, request]) => id === sessionId && request.ref === h.ref)).toHaveLength(1);
            expect(await h.mgmt.readSessionWorkflowCard(sessionId, { name: h.ref })).toMatchObject({ attached: true, name: h.ref });
            await queuedPrompt(sessionId, h.ref, true);
            expect(calls(), "seven roots, one attachment, two orchestration starts and two messages enqueues")
                .toEqual([7, 1, 2, 2]);
        });
    });

it("unwinds a partially started fixture even when one stop fails, retaining both errors", async () => {
    const startError = new Error("management start failed");
    const stopError = new Error("management stop failed");
    const calls = [];
    let artifactDir;
    const error = await caught(() => harness({}, {
        FilesystemArtifactStore: class {
            constructor(dir) { artifactDir = dir; expect(fs.statSync(dir).isDirectory()).toBe(true); }
        },
        PilotSwarmClient: class {
            async start() { calls.push("client.start"); }
            async stop() { calls.push("client.stop"); }
        },
        PilotSwarmManagementClient: class {
            async start() { calls.push("management.start"); throw startError; }
            async stop() { calls.push("management.stop"); throw stopError; }
        },
    }, async () => "unused-in-cleanup-case"));
    expect(error?.error).toBe(stopError);
    expect(error?.suppressed).toBe(startError);
    expect(calls).toEqual(["client.start", "management.start", "management.stop", "client.stop"]);
    expect(typeof artifactDir).toBe("string");
    expect(fs.existsSync(artifactDir)).toBe(false);
});

it("R8 persisted API updates reject rebinding as a whole; ordinary owner renames still work",
    { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const store = new URL(env.store);
        const storage = resolveStorageConfig({ options: { store: env.store } });
        if (!["postgres:", "postgresql:"].includes(store.protocol)
            || !["127.0.0.1", "localhost", "[::1]"].includes(store.hostname)
            || ["host", "hostaddr", "service", "options"].some(key => store.searchParams.has(key))
            || storage.runtime.provider !== "postgres" || storage.duroxide.provider !== "postgres"
            || storage.runtime.useManagedIdentity || storage.runtime.graph?.enabled
            || [storage.runtime.url, storage.duroxide.url, storage.runtime.sessionCatalogUrl, storage.runtime.factStoreUrl]
                .some(url => url !== undefined && url !== env.store)
            || [process.env.HORIZON_DATABASE_URL, process.env.PILOTSWARM_CMS_FACTS_DATABASE_URL,
                process.env.AZURE_STORAGE_ACCOUNT_URL, process.env.AZURE_STORAGE_CONNECTION_STRING].some(Boolean)) {
            throw new Error("Identity rebind integration requires isolated loopback PostgreSQL and local artifact storage");
        }
        const sdk = await import("pilotswarm-sdk");
        const registry = await import("../../dist/identity-registry.js");
        const { registerRunAsMeIdentities: registerBuiltIdentities } = await import("../helpers/identity-registry.mjs");
        await withFixtureResources(async cleanup => {
            registry.resetIdentityRegistryForTests();
            cleanup.defer(() => registry.resetIdentityRegistryForTests());
            registerBuiltIdentities();
            sdk.sealIdentityRegistry({ env: {} });
            const h = cleanup.adopt(await harness(env, sdk), fixture => fixture.close());
            const previousArtifactDir = process.env.ARTIFACT_DIR;
            process.env.ARTIFACT_DIR = h.artifactDir;
            cleanup.defer(() => {
                if (previousArtifactDir === undefined) delete process.env.ARTIFACT_DIR;
                else process.env.ARTIFACT_DIR = previousArtifactDir;
            });
            const [{ default: express }, { PortalRuntime }, { createApiRouter }] = await Promise.all([
                import("express"), import("../../../app/web/runtime.js"), import("../../../app/web/api/router.js"),
            ]);
            const runtime = new PortalRuntime({ store: env.store, mode: "remote" });
            runtime.transport.client = h.client;
            runtime.transport.mgmt = h.mgmt;
            runtime.started = true;
            runtime.authz = { ...runtime.authz, enforce: true };
            const app = express();
            app.use(express.json());
            app.use("/api/v1", createApiRouter({ runtime, requireAuth(req, res, next) {
                const principal = req.get("x-test-user") === "alice" ? ALICE : req.get("x-test-user") === "bob" ? BOB : null;
                if (!principal) return res.status(401).json({ error: { code: "UNAUTHENTICATED" } });
                req.auth = { principal, authorization: { allowed: true, role: "user" } };
                next();
            } }));
            let listened = false;
            const http = cleanup.adopt(createServer(app), server => new Promise((resolve, reject) => {
                server.close(error => error && (listened || error.code !== "ERR_SERVER_NOT_RUNNING") ? reject(error) : resolve());
            }));
            http.listen(0, "127.0.0.1");
            await once(http, "listening");
            listened = true;
            const patch = async (sessionId, body, user = "alice") => {
                const response = await fetch(`http://127.0.0.1:${http.address().port}/api/v1/management/sessions/${sessionId}`, {
                    method: "PATCH", headers: { "content-type": "application/json", "x-test-user": user },
                    body: JSON.stringify(body), signal: AbortSignal.timeout(15_000),
                });
                return { status: response.status, body: await response.json() };
            };
            const cms = `"${env.cmsSchema}"`, queue = `"${env.duroxideSchema}"`;
            const tables = [`${cms}.sessions`, `${cms}.session_owners`, `${queue}.instances`, `${queue}.orchestrator_queue`];
            const snapshot = async () => (await h.db.query(`SELECT ${tables.map((table, i) =>
                `ARRAY(SELECT to_jsonb(t)::text FROM ${table} t ORDER BY 1) AS t${i}`).join(", ")}`)).rows[0];
            const stored = async sessionId => (await h.db.query(
                `SELECT s.title, s.identity, s.identity_binding, COALESCE(s.root_session_id, s.session_id) AS root_session_id,
                    u.provider, u.subject FROM ${cms}.sessions s
                    JOIN ${cms}.session_owners so ON so.session_id = s.session_id
                    JOIN ${cms}.users u ON u.user_id = so.user_id WHERE s.session_id = $1`, [sessionId])).rows;
            const conflict = { status: 409, body: { ok: false, code: "IDENTITY_BINDING_IMMUTABLE",
                error: "The session identity cannot be changed.", fix: "Create a new independent session." } };

            for (const identityId of ["user", "default"]) {
                const sessionId = randomUUID();
                await h.client.createSession({ sessionId, owner: ALICE, identityId });
                const title = `owner-renamed-${identityId}`;
                const ordinary = await patch(sessionId, { title });
                expect(ordinary.status, JSON.stringify(ordinary)).toBe(200);
                const expected = [{
                    title, identity: identityId, identity_binding: identityId === "user" ? "owner-token-broker" : "ambient",
                    root_session_id: sessionId, provider: ALICE.provider, subject: ALICE.subject,
                }];
                expect(await stored(sessionId), "the ordinary rename actually reached PostgreSQL").toEqual(expected);
                const before = await snapshot();
                const other = identityId === "user" ? "default" : "user";
                for (const selector of [
                    { identity: other }, { identity: identityId }, { identity: null }, { identity: "" },
                    { options: { identityId: other } }, { patch: { identityId: other } }, { input: { identityId: other } },
                ]) {
                    expect(await patch(sessionId, { title: "must-not-apply", ...selector })).toEqual(conflict);
                    expect(await stored(sessionId)).toEqual(expected);
                    expect(await snapshot(), "no partial rename, owner change, session or queued work").toEqual(before);
                }
                expect(await patch(sessionId, { title: "must-not-apply", identity: other, owner: BOB })).toEqual({
                    status: 400, body: { ok: false, code: "IDENTITY_SELECTOR_INVALID",
                        error: "The caller cannot set the session owner or credentials.",
                        fix: "Send only the logical identity and ordinary create options." },
                });
                expect(await snapshot()).toEqual(before);
                if (identityId === "user") {
                    const hidden = await patch(sessionId, { title: "must-not-apply", identity: other }, "bob");
                    expect(hidden.status).toBe(404);
                    expect(hidden.body.error.code).toBe("NOT_FOUND");
                    expect(await snapshot(), "another principal neither learns a binding conflict nor changes storage").toEqual(before);
                }
                const finalTitle = `${title}-after-refusals`;
                expect((await patch(sessionId, { title: finalTitle })).status).toBe(200);
                expect(await stored(sessionId)).toEqual([{ ...expected[0], title: finalTitle }]);
            }
        });
    });
