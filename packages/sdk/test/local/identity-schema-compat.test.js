import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import pg from "pg";
import { NodeSdkTransport } from "../../../app/host/src/node-sdk-transport.js";
import { PortalRuntime } from "../../../app/web/runtime.js";
import { PgSessionCatalog } from "../../src/cms.ts";
import { compileWorkflow } from "../../src/workflow/compiler.ts";
import { canonicalJson, sha256Hex } from "../../src/workflow/json.ts";
import { intakeEnvelopeSha256 } from "../../src/workflow/intake.ts";
import { runWorkflowIntakeClaim } from "../../src/workflow/intake-activities.ts";
import { workflowLiveControllerInstanceId } from "../../src/workflow/runtime.ts";
import { WorkflowStore, nodeExecutionIdFor } from "../../src/workflow/store.ts";
import { useSuiteEnv } from "../helpers/local-env.js";
import { resetIdentityRegistryForTests } from "../../src/identity-registry.ts";
import { registerRunAsMeIdentities } from "../helpers/run-as-me-src.js";
// The stock host and portal load the SDK package (dist): the shared helper sets that registry.
import { useRunAsMeRegistry as useHostRunAsMeRegistry } from "../helpers/identity-registry.mjs";
import { rootBinding } from "../helpers/identity-root-src.js";
import { rootBinding as distRootBinding } from "../helpers/identity-root.mjs";

const getEnv = useSuiteEnv(import.meta.url);
// The deployment registers user (Run-as-me). This suite runs the SDK from src, so it sets src's registry (the shared
// helper in ../helpers/identity-registry.mjs drives dist's): { default, user } when on, { default } otherwise.
function useRunAsMeRegistry(on = true) { resetIdentityRegistryForTests(); if (on) registerRunAsMeIdentities(); }
const OWNER = { provider: "compat", subject: "alice" };
const SCHEMA_ENV = ["PILOTSWARM_CMS_SCHEMA", "PILOTSWARM_DUROXIDE_SCHEMA"];
const SENDS = `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: schema-compat, version: "1.0.0" }
initial: tell
contracts:
  Note@1: { schema: true }
states:
  tell:
    type: messaging
    mode: send
    recipient: { parent: true }
    contract: Note@1
    input: { note: "hello" }
    transition: { next: { sent: done, failure: failed } }
  done: { type: terminal, outcome: succeeded }
  failed: { type: terminal, outcome: failed }
`;
let savedEnv;

beforeEach(() => {
    savedEnv = Object.fromEntries(SCHEMA_ENV.map((key) => [key, process.env[key]]));
});

afterEach(() => {
    for (const key of SCHEMA_ENV) {
        if (savedEnv[key] === undefined) delete process.env[key];
        else process.env[key] = savedEnv[key];
    }
    useRunAsMeRegistry(false);
    useHostRunAsMeRegistry(false);
});

async function verifyWorkflowRoundTrip(env, catalog) {
    const pool = new pg.Pool({ connectionString: env.store, max: 4 });
    const store = new WorkflowStore(pool, env.cmsSchema);
    const parentSessionId = randomUUID();
    const recipientSessionId = randomUUID();
    const workflowSessionId = randomUUID();
    const runId = randomUUID();
    const operationId = randomUUID();
    const compiled = compileWorkflow(SENDS);
    try {
        await catalog.createSession(parentSessionId, { owner: OWNER, ...rootBinding() });
        await catalog.createSession(recipientSessionId, { owner: OWNER, ...rootBinding() });
        await catalog.createWorkflowSession(workflowSessionId, { parentSessionId, owner: OWNER,
            creationConfig: { workflow: { requestSha256: operationId } } });
        await store.createDefinition({
            workflowSessionId, parentSessionId, notifyParent: false, yaml: SENDS, compiled,
            actor: { kind: "system", name: "identity-schema-compat" }, operationId,
            requestSha256: operationId, publish: true, title: "Schema compatibility",
            start: { runId, mode: "live", controllerInstanceId: workflowLiveControllerInstanceId(workflowSessionId),
                inputsText: "{}", kvText: "{}", testAgentMode: null },
        });
        const payloadText = canonicalJson({ note: "legacy" });
        const refusal = (code) => ({ result: { outcome: code, resultKind: "runtime_error",
            valueText: canonicalJson({ code, message: code }), winner: "controller" } });
        const enter = async (ordinal, predecessorId) => {
            const exchangeId = nodeExecutionIdFor(runId, "root", "tell", ordinal);
            await store.enterNode({
                runId, nodeExecutionId: exchangeId, scopeId: "root", nodeId: "tell", ordinal,
                nodeType: "messaging", predecessorId, arrivalRoute: null, inputText: payloadText,
                kvRevision: 1, waitSeconds: null, immediate: null,
                send: { recipient: recipientSessionId, contract: "Note@1", payloadText, correlationText: "{}",
                    refused: { unavailable: refusal("unavailable"), forbidden: refusal("forbidden") } },
            });
            return exchangeId;
        };
        const exchangeId = await enter(1, null);
        await expect(store.beginDelivery(exchangeId, {
            refused: { unavailable: refusal("unavailable"), forbidden: refusal("forbidden") }, ended: null,
            delivered: { stateId: "tell", projection: () => ({ sessionId: workflowSessionId }) },
        })).resolves.toMatchObject({ kind: "deliver" });
        const claimExchangeId = await enter(2, exchangeId);
        const fields = { v: 1, exchangeId: claimExchangeId, workflowSessionId, runId, recipientSessionId,
            contract: "Note@1", payloadSha256: sha256Hex(payloadText) };
        const envelope = { ...fields, envelopeSha256: intakeEnvelopeSha256(fields) };
        await pool.query(`UPDATE "${env.cmsSchema}".workflow_outbox
            SET attempts = attempts + 1, last_attempt_at = clock_timestamp(),
                intake_mode = 'durable', attempt_token = $2
            WHERE exchange_id = $1 AND attempts = 0`, [claimExchangeId, randomUUID()]);
        await expect(runWorkflowIntakeClaim({ store, sleep: async () => {} }, {
            recipientSessionId, envelope, claimId: randomUUID(), mode: "accept",
        }, () => {})).resolves.toMatchObject({ ok: true, result: { result: "accepted" } });
    } finally {
        await pool.end();
    }
}

describe("identity schema compatibility", () => {
    it("attests a fresh 0105 session as managed through the stock host and portal", async () => {
        const env = getEnv();
        useHostRunAsMeRegistry(false);
        process.env.PILOTSWARM_CMS_SCHEMA = env.cmsSchema;
        process.env.PILOTSWARM_DUROXIDE_SCHEMA = env.duroxideSchema;
        // The suite's facts store (initialized by the helper): runtime never creates the default one.
        process.env.PILOTSWARM_FACTS_SCHEMA = env.factsSchema;
        const transport = new NodeSdkTransport({ store: env.store, mode: "remote" });
        const runtime = new PortalRuntime({ store: env.store, mode: "local" });
        runtime.start = async () => {};
        runtime.authz = { ...runtime.authz, enforce: false };
        runtime.transport = transport;

        try {
            await transport.start();
            const sessionId = randomUUID();
            // The transport's catalog is the dist build's: its own registry gives the default's name and pin.
            await transport.mgmt._catalog.createSession(sessionId, { owner: OWNER, ...distRootBinding() });
            const auth = { principal: OWNER, authorization: { role: "user" } };

            await expect(runtime.call("getSessionEvents", { sessionId }, auth)).resolves.toEqual([]);
            await expect(transport.getSessionAccess(sessionId, OWNER)).resolves.toMatchObject({
                rootSessionId: sessionId,
                identityMode: "default",
                identityOwner: null,
                viewerIsIdentityOwner: false,
            });
        } finally {
            await transport.stop();
        }
    }, 120_000);

    it("delivers and claims an ordinary Workflow message on a fresh 0105 schema", async () => {
        const env = getEnv();
        useRunAsMeRegistry(false);
        const catalog = await PgSessionCatalog.create(env.store, env.cmsSchema);
        try {
            await catalog.initialize();
            await verifyWorkflowRoundTrip(env, catalog);
        } finally {
            await catalog.close();
        }
    }, 120_000);

    it("keeps migrated 0115 identity state protected after identity creation is turned off", async () => {
        const env = getEnv();
        useRunAsMeRegistry();
        const migrated = await PgSessionCatalog.create(env.store, env.cmsSchema);
        const userSessionId = randomUUID();
        try {
            await migrated.initialize();
            await migrated.createSession(userSessionId, { owner: OWNER, identityMode: "user", identityId: "user", identityPin: "owner-token-broker", trustedBootstrap: true });
            // A nameless owner-bound create would store an unresolved sentinel: it is refused and leaves no row.
            const nameless = randomUUID();
            await expect(migrated.createSession(nameless, { owner: OWNER, identityMode: "user", trustedBootstrap: true }))
                .rejects.toMatchObject({ code: "IDENTITY_BINDING_REQUIRED", status: 409 });
            await expect(migrated.getSession(nameless)).resolves.toBeNull();
        } finally {
            await migrated.close();
        }

        useRunAsMeRegistry(false);
        const reopened = await PgSessionCatalog.create(env.store, env.cmsSchema);
        try {
            await reopened.initialize();
            await expect(reopened.getSessionIdentity(userSessionId)).resolves.toEqual({
                mode: "user", provider: OWNER.provider, subject: OWNER.subject, rootSessionId: userSessionId,
                incarnation: expect.any(String),
                // Migration 0114: the root stores the exact name and the built-in pin its writer named (storage supplies
                // none: a create that names no identity is refused).
                identity: "user",
                binding: "owner-token-broker",
            });
            await verifyWorkflowRoundTrip(env, reopened);
        } finally {
            await reopened.close();
        }
    }, 120_000);
});
