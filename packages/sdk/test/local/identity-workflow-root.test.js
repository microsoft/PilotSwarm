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
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { registerScriptedProvider } from "../helpers/scripted-workers.js";
import { makeTestPackageFiles } from "../helpers/workflow-surface-scenario.mjs";
import { registerRunAsMeIdentities } from "../helpers/run-as-me-src.js";
import { PilotSwarmClient, PilotSwarmManagementClient, FilesystemArtifactStore } from "../../src/index.ts";
import { PgSessionCatalog } from "../../src/cms.ts";
import {
    ambientProvider, declareNoInteractionPolicy, ownerTokenBrokerProvider, registerIdentity, resetIdentityRegistryForTests,
} from "../../src/identity-registry.ts";
import { configureUserSessionSettings, parseUserSessionSettings, resetUserSessionSettingsForTests } from "../../src/user-session-settings.ts";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 180_000;
const ALICE = Object.freeze({ provider: "test", subject: `alice-${randomUUID()}` });
const BOB = Object.freeze({ provider: "test", subject: `bob-${randomUUID()}` });

/** { default, user }: the ordinary Run-as-me deployment. */
function runAsMeRegistry() { resetIdentityRegistryForTests(); registerRunAsMeIdentities(); }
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

beforeAll(runAsMeRegistry);
afterAll(() => { resetIdentityRegistryForTests(); resetUserSessionSettingsForTests(); });

async function caught(call) {
    try { await call(); return null; } catch (error) { return error; }
}

async function harness(env) {
    const artifactDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-w3-artifacts-"));
    // No worker runs, so the model is never called; the provider only names a model for the create.
    const modelProvidersPath = await registerScriptedProvider(env, "http://127.0.0.1:9");
    const common = { store: env.store, duroxideSchema: env.duroxideSchema, cmsSchema: env.cmsSchema, factsSchema: env.factsSchema, modelProvidersPath };
    const client = new PilotSwarmClient(common);
    await client.start();
    const mgmt = new PilotSwarmManagementClient({ ...common, artifactStore: new FilesystemArtifactStore(artifactDir), workflowCommands: {} });
    await mgmt.start();
    const attaches = [];
    const attach = mgmt.attachSessionWorkflowPackage.bind(mgmt);
    mgmt.attachSessionWorkflowPackage = async (sessionId, ...rest) => { attaches.push(sessionId); return attach(sessionId, ...rest); };
    const catalog = await PgSessionCatalog.create(env.store, env.cmsSchema);
    await catalog.initialize();
    const db = new pg.Client({ connectionString: env.store });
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
    const ref = `${pkgName}/${wfName}`;
    const close = async () => {
        await db.end().catch(() => {});
        await catalog.close?.().catch(() => {});
        await mgmt.deleteAgentPackage(pkgName, null, true, { scope: "shared" }).catch(() => {});
        await mgmt.stop().catch(() => {});
        await client.stop().catch(() => {});
        fs.rmSync(artifactDir, { recursive: true, force: true });
    };
    return { client, mgmt, catalog, counts, instanceOf, ref, close, common };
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

                configureUserSessionSettings(parseUserSessionSettings({}, { workflows: false }));
                try {
                    const before = await h.counts();
                    const error = await caught(() => h.mgmt.createSessionForWorkflow(h.ref, { client: h.client, owner: ALICE, identityId: "user" }));
                    expect(error?.code).toBe("IDENTITY_SESSION_DENIED");
                    expect(error?.message).toMatch(/does not run Workflows as you/);
                    expect(await h.counts(), "Workflows off as you: nothing was created, attached or queued").toEqual(before);
                } finally {
                    resetUserSessionSettingsForTests();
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
