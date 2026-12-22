/**
 * Requirement 16, option A: the owner's identity picker context is stored on the tree's root at create, from the same
 * verified sources the picker uses, and never changes. On the real PgSessionCatalog and the SDK create path.
 *
 * - Each create path stores { surface, personSignedIn } on the root (REQ16 visibility rule): personSignedIn is true only
 *   when the portal stamped a verified signed-in person; the SDK's default ("sdk", with an owner too), MCP ("mcp"), the
 *   worker's agent-created roots ("worker") and any context a direct-store caller supplies store false. Nothing else of
 *   the context (route, agent name, client restriction) is stored.
 * - A child, a Workflow session and a Workflow step store nothing of their own and read the root's; a child created
 *   from another surface does not change what its tree reads.
 * - The stored value cannot change: an UPDATE of the column is refused, a create retry with another context leaves it.
 * - A legacy root (no stored context) answers null: the catalog fails closed (LOGICAL_IDENTITY_CONTEXT_UNAVAILABLE).
 *
 * Run: npx vitest run test/local/logical-identity-bind-context.test.js
 */
import { describe, it, expect, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { useSuiteEnv } from "../helpers/local-env.js";
import { PilotSwarmClient } from "../helpers/local-workers.js";
import { registerScriptedProvider } from "../helpers/scripted-workers.js";
import { PgSessionCatalog } from "../../src/cms.ts";
import { clientWorkflowAgentChildCreator } from "../../src/workflow/agent-host.ts";
import {
    ambientProvider, declareNoInteractionPolicy, ownerTokenBrokerProvider, registerIdentity, resetIdentityRegistryForTests,
    sealIdentityRegistry,
} from "../../src/identity-registry.ts";
import { rootBinding } from "../helpers/identity-root-src.js";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 120_000;
const ALICE = Object.freeze({ provider: "test", subject: `alice-ctx-${randomUUID()}` });

function sealRegistry() {
    resetIdentityRegistryForTests();
    registerIdentity({ id: "default", label: "Default", provider: ambientProvider(), default: true });
    registerIdentity({ id: "me", label: "Me", provider: ownerTokenBrokerProvider(),
        policy: { ownerBound: true, sharing: "private", canBind: principal => Boolean(principal?.subject) } });
    declareNoInteractionPolicy();
    return sealIdentityRegistry();
}
afterAll(() => resetIdentityRegistryForTests());

async function caught(call) {
    try { await call(); return null; } catch (error) { return error; }
}

describe("the root's stored identity picker context", () => {
    const cleanup = [];
    afterAll(async () => { while (cleanup.length) await cleanup.pop()(); });

    async function setup() {
        const env = getEnv();
        sealRegistry();
        const catalog = await PgSessionCatalog.create(env.store, env.cmsSchema);
        await catalog.initialize();
        cleanup.push(() => catalog.close());
        const modelProvidersPath = await registerScriptedProvider(env, "http://127.0.0.1:9/v1");
        const client = new PilotSwarmClient({ store: env.store, duroxideSchema: env.duroxideSchema, cmsSchema: env.cmsSchema,
            factsSchema: env.factsSchema, modelProvidersPath });
        await client.start();
        cleanup.push(() => client.stop());
        const column = async id => (await catalog.pool.query(
            `SELECT identity_bind_context FROM "${env.cmsSchema}".sessions WHERE session_id = $1`, [id])).rows[0]?.identity_bind_context ?? null;
        return { env, catalog, client, column };
    }

    it("each create path stores the root's surface and whether a verified person signed in, and nothing else", { timeout: TIMEOUT }, async () => {
        const { catalog, client, column } = await setup();
        const cases = [
            [{ identityBindContext: { surface: "portal", route: "generic", personSignedIn: true } }, { surface: "portal", personSignedIn: true }],
            [{ identityBindContext: { surface: "portal", route: "generic", restrictedClient: true } }, { surface: "portal", personSignedIn: false }],
            [{ identityBindContext: { surface: "portal", route: "generic" } }, { surface: "portal", personSignedIn: false }],
            // A direct-store SDK root bound to an owner: no person signed in.
            [{}, { surface: "sdk", personSignedIn: false }],
            // A direct-store caller cannot claim a person.
            [{ identityBindContext: { surface: "sdk", route: "generic", personSignedIn: true } }, { surface: "sdk", personSignedIn: false }],
            [{ identityBindContext: { surface: "mcp", route: "generic", personSignedIn: true } }, { surface: "mcp", personSignedIn: false }],
            [{ identityBindContext: { surface: "sdk", route: "workflow" } }, { surface: "sdk", personSignedIn: false }],
            [{ identityId: "me", identityBindContext: { surface: "portal", route: "generic", personSignedIn: true } }, { surface: "portal", personSignedIn: true }],
            // A named agent's root (createSessionForAgent passes the SDK's agent route): the agent name is not stored.
            [{ identityBindContext: { surface: "sdk", route: "agent", agentName: "researcher" } }, { surface: "sdk", personSignedIn: false }],
            // An agent-created root (the worker's spawn of a new root): no person is the caller.
            [{ identityBindContext: { surface: "worker", route: "agent", agentName: "researcher", personSignedIn: true } }, { surface: "worker", personSignedIn: false }],
        ];
        for (const [extra, stored] of cases) {
            const id = randomUUID();
            await client.createSession({ sessionId: id, owner: ALICE, ...extra });
            expect(await column(id), JSON.stringify(extra)).toEqual(stored);
            expect(await catalog.getTreeBindContext(id)).toEqual(stored);
        }
    });

    it("a child, a Workflow session and a Workflow step store nothing and read the root's; another surface never changes it",
        { timeout: TIMEOUT }, async () => {
            const { catalog, client, column } = await setup();
            const root = randomUUID();
            const restricted = { surface: "portal", personSignedIn: true };
            await client.createSession({ sessionId: root, owner: ALICE, identityBindContext: { ...restricted, route: "generic" } });
            const child = randomUUID();
            // A child created from a direct-store SDK caller: its own context is not stored and never read.
            await client.createSession({ sessionId: child, parentSessionId: root, nestingLevel: 1, owner: ALICE,
                identityAccess: { sessionId: root }, identityBindContext: { surface: "sdk", route: "generic" } });
            const workflowSessionId = randomUUID();
            expect(await catalog.createWorkflowSession(workflowSessionId, { parentSessionId: root, owner: ALICE,
                creationConfig: { workflow: { requestSha256: "bind-context" } } })).toEqual({ created: true });
            const hostClient = () => ({ start: async () => {}, stop: async () => {},
                createSession: async config => { await client.createSession(config); return { send: async () => {} }; } });
            const step = { sessionId: randomUUID(), parentSessionId: workflowSessionId, nestingLevel: 2, owner: ALICE, title: "Workflow step: ctx",
                prompt: "ctx", clientMessageId: `cm-${randomUUID()}`, sender: { kind: "agent", sessionId: workflowSessionId, display: "Workflow" } };
            await clientWorkflowAgentChildCreator(hostClient, catalog)(step);
            for (const id of [child, workflowSessionId, step.sessionId]) {
                expect(await column(id), id).toBeNull();
                expect(await catalog.getTreeBindContext(id), id).toEqual(restricted);
            }
            expect(await catalog.getTreeBindContext(root)).toEqual(restricted);
        });

    it("the stored context cannot change: an update is refused and a create retry leaves it", { timeout: TIMEOUT }, async () => {
        const { env, catalog, client, column } = await setup();
        const root = randomUUID();
        await client.createSession({ sessionId: root, owner: ALICE, identityBindContext: { surface: "portal", route: "generic", personSignedIn: true } });
        for (const value of [{ surface: "portal", personSignedIn: false }, { surface: "sdk", personSignedIn: false }, null]) {
            const error = await caught(() => catalog.pool.query(
                `UPDATE "${env.cmsSchema}".sessions SET identity_bind_context = $2::jsonb WHERE session_id = $1`,
                [root, value === null ? null : JSON.stringify(value)]));
            expect(String(error?.message), JSON.stringify(value)).toMatch(/IDENTITY_SESSION_IMMUTABLE/);
        }
        // A legacy root cannot be given one later either.
        const legacy = randomUUID();
        await catalog.createSession(legacy, { model: "gpt-test", owner: ALICE, ...rootBinding() });
        expect(String((await caught(() => catalog.pool.query(
            `UPDATE "${env.cmsSchema}".sessions SET identity_bind_context = $2::jsonb WHERE session_id = $1`,
            [legacy, JSON.stringify({ surface: "portal", personSignedIn: true })])))?.message)).toMatch(/IDENTITY_SESSION_IMMUTABLE/);
        // A create retry with another context does not change it.
        await caught(() => client.createSession({ sessionId: root, owner: ALICE, identityBindContext: { surface: "sdk", route: "generic" } }));
        expect(await column(root)).toEqual({ surface: "portal", personSignedIn: true });
    });

    it("a legacy root without a stored context answers null, for itself and its children", { timeout: TIMEOUT }, async () => {
        const { catalog, column } = await setup();
        const legacy = randomUUID();
        await catalog.createSession(legacy, { model: "gpt-test", owner: ALICE, ...rootBinding() });
        const child = randomUUID();
        await catalog.createSession(child, { model: "gpt-test", owner: ALICE, parentSessionId: legacy });
        expect(await column(legacy)).toBeNull();
        expect(await catalog.getTreeBindContext(legacy)).toBeNull();
        expect(await catalog.getTreeBindContext(child)).toBeNull();
        expect(await catalog.getTreeBindContext(randomUUID())).toBeNull();
    });
});
