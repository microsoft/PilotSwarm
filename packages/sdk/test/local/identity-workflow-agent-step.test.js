/**
 * On the production path with no worker, model or cluster credential: the Workflow agent
 * host's client creator -> the SDK client -> PostgreSQL. An agent step of a Run-as-me Workflow is created without an
 * identityAccess grant (the host has none), inherits the Workflow's identity and root, and is verified as stored before it
 * is used. A pre-existing row with the step's id that is not that step is refused (IDENTITY_STEP_MISMATCH) and nothing is
 * sent. The trusted marker does not open any other parent, and a managed Workflow's step is created as before.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { useSuiteEnv } from "../helpers/local-env.js";
import { PilotSwarmClient } from "../helpers/local-workers.js";
import { PgSessionCatalog } from "../../src/cms.ts";
import { clientWorkflowAgentChildCreator } from "../../src/workflow/agent-host.ts";
import { WORKFLOW_STEP_PARENT } from "../../src/identity-sessions.ts";
import { resetIdentityRegistryForTests } from "../../src/identity-registry.ts";
import { admittedUserRoot, registerRunAsMeIdentities } from "../helpers/run-as-me-src.js";
import { registerScriptedProvider } from "../helpers/scripted-workers.js";
import { rootBinding } from "../helpers/identity-root-src.js";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 120_000;

// The deployment registers user (Run-as-me). This suite runs the SDK from src, so it sets src's registry (the shared
// helper in ../helpers/identity-registry.mjs drives dist's): { default, user } when on, { default } otherwise.
function useRunAsMeRegistry(on = true) { resetIdentityRegistryForTests(); if (on) registerRunAsMeIdentities(); }
beforeAll(() => useRunAsMeRegistry());
afterAll(() => useRunAsMeRegistry(false));

async function caught(call) {
    try { await call(); return null; } catch (error) { return error; }
}

async function fixture(env) {
    const catalog = await PgSessionCatalog.create(env.store, env.cmsSchema);
    await catalog.initialize();
    const ALICE = { provider: "test", subject: `alice-${randomUUID()}` };
    const BOB = { provider: "test", subject: `bob-${randomUUID()}` };
    const root = randomUUID();
    const other = randomUUID();
    const managed = randomUUID();
    await catalog.createSession(root, admittedUserRoot(root, { owner: ALICE }));
    await catalog.createSession(other, admittedUserRoot(other, { owner: ALICE }));
    await catalog.createSession(managed, { owner: ALICE, ...rootBinding() });
    const workflow = async parentSessionId => {
        const id = randomUUID();
        expect(await catalog.createWorkflowSession(id, { parentSessionId, owner: ALICE,
            creationConfig: { workflow: { requestSha256: "identity-agent-step" } } })).toEqual({ created: true });
        return id;
    };
    return { catalog, ALICE, BOB, root, other, managed, wfUser: await workflow(root), wfManaged: await workflow(managed) };
}

function stepSpec(parentSessionId, owner, sessionId = randomUUID()) {
    return {
        sessionId, parentSessionId, nestingLevel: 2, owner, title: "Workflow step: check", prompt: "check",
        clientMessageId: `cm-${sessionId}`, sender: { kind: "agent", sessionId: parentSessionId, display: "Workflow" },
    };
}

describe("a Run-as-me Workflow's agent step on the real client", () => {
    it("is created under the Workflow, verified as stored, and a mismatched row is refused", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const f = await fixture(env);
        // A credential-free shared provider so session creation can stamp a model; no model is ever called (nothing runs a turn).
        const modelProvidersPath = await registerScriptedProvider(env, "http://127.0.0.1:9/v1");
        const client = new PilotSwarmClient({ store: env.store, duroxideSchema: env.duroxideSchema, cmsSchema: env.cmsSchema, factsSchema: env.factsSchema, modelProvidersPath });
        await client.start();
        const created = [];
        const sent = [];
        // The host's client, with the first prompt recorded instead of queued (no worker runs here).
        const hostClient = () => ({
            start: async () => {},
            stop: async () => {},
            createSession: async config => {
                const session = await client.createSession(config);
                created.push(config.sessionId);
                return { send: async prompt => { sent.push([config.sessionId, prompt]); } };
            },
        });
        const create = clientWorkflowAgentChildCreator(hostClient, f.catalog);
        try {
            // 1. The step of a Run-as-me Workflow: created with no identityAccess, in the Workflow's identity tree.
            const good = stepSpec(f.wfUser, f.ALICE);
            await create(good);
            const identity = await f.catalog.getSessionIdentity(good.sessionId);
            expect(identity).toMatchObject({ mode: "user", provider: f.ALICE.provider, subject: f.ALICE.subject, rootSessionId: f.root });
            expect((await f.catalog.getSession(good.sessionId))?.parentSessionId).toBe(f.wfUser);
            expect(sent.map(([id]) => id)).toEqual([good.sessionId]);

            // 2. A row with the step's id that is not this step (a managed session, and a child of another tree): refused
            //    before anything is sent, and the row is left as it was.
            const squatManaged = randomUUID();
            await f.catalog.createSession(squatManaged, { owner: f.ALICE, ...rootBinding() });
            const squatOther = randomUUID();
            await f.catalog.createSession(squatOther, { parentSessionId: f.other, owner: f.ALICE });
            for (const id of [squatManaged, squatOther]) {
                const error = await caught(() => create(stepSpec(f.wfUser, f.ALICE, id)));
                expect(error?.code, String(error?.message)).toBe("IDENTITY_STEP_MISMATCH");
                expect(client.sessionConfigs?.has?.(id) ?? false).toBe(false);
            }
            expect((await f.catalog.getSessionIdentity(squatManaged))?.mode).toBe("default");
            expect((await f.catalog.getSession(squatOther))?.parentSessionId).toBe(f.other);
            expect(sent.map(([id]) => id)).toEqual([good.sessionId]);

            // 3. The marker opens nothing else: a Run-as-me parent that is not a Workflow, another owner, an unknown parent.
            for (const [parent, owner] of [[f.root, f.ALICE], [f.wfUser, f.BOB], [randomUUID(), f.ALICE]]) {
                const id = randomUUID();
                const error = await caught(() => client.createSession({ sessionId: id, parentSessionId: parent, owner, [WORKFLOW_STEP_PARENT]: true }));
                expect(error?.code, String(error?.message)).toMatch(/^IDENTITY_/);
                expect(await f.catalog.getSession(id)).toBeNull();
            }
            // Without the marker, a Run-as-me Workflow still refuses a child (no identityAccess): unchanged.
            expect((await caught(() => client.createSession({ sessionId: randomUUID(), parentSessionId: f.wfUser, owner: f.ALICE })))?.code)
                .toMatch(/^IDENTITY_/);

            // 4. A managed Workflow's step: created exactly as before, managed.
            const plain = stepSpec(f.wfManaged, f.ALICE);
            await create(plain);
            expect((await f.catalog.getSessionIdentity(plain.sessionId))?.mode).toBe("default");
            expect(created).toEqual([good.sessionId, plain.sessionId]);
        } finally {
            await client.stop();
            await f.catalog.close();
        }
    });
});
