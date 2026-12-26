/**
 * REQ16 visibility rule (team/owner/req/asme-visibility-rule): As Me is visible whenever the caller is signed in as a
 * person (portal Entra login; MCP or SDK in Web API mode after `pilotswarm auth login`), and hidden for direct-store
 * SDK/MCP and for shared or service bearer tokens.
 *
 * Parity matrix: for each caller kind, a root created by that caller stores a record (the real portal runtime's or
 * MCP tool's create stamp, projected by the SDK writer's rootBindRecord), and the agent tool in that tree
 * (listLogicalIdentities over the stored record) lists exactly what that caller kind's own picker lists, in order.
 * Covers an As Me root (current = as-me) and an owner who lost As Me (current only).
 *
 * The pickers are the shipped code: the portal runtime's listBindableIdentities op (Entra claims stamped by
 * stampClientRestriction, as entra.js does), the MCP list_bindable_identities tool in web mode (over the portal) and
 * in direct mode, and the SDK's direct-store PilotSwarmManagementClient.listBindableIdentities.
 *
 * Run: node --test mcp/test/unit/identity-person-parity.unit.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
    ambientProvider, declareNoInteractionPolicy, listLogicalIdentities, ownerTokenBrokerProvider, PilotSwarmManagementClient,
    registerIdentity, rootBindRecord, storedPickerContext,
} from "pilotswarm-sdk";
import { normalizeEntraPrincipal } from "../../../web/auth/normalize/entra.js";
import { honourNonPersonalRequest, NON_PERSONAL_HEADER, RESTRICTED_CLIENT_IDS_SETTING, stampClientRestriction } from "../../../web/auth/client-restriction.js";
import { registerSessionTools } from "../../dist/src/tools/sessions.js";

const PORTAL_CLIENT = "11111111-1111-1111-1111-111111111111";
const MCP_SERVICE_CLIENT = "22222222-2222-2222-2222-222222222222";
const OTHER_SERVICE_CLIENT = "44444444-4444-4444-4444-444444444444";
const ENV = { [RESTRICTED_CLIENT_IDS_SETTING]: MCP_SERVICE_CLIENT };
const ALICE = Object.freeze({ provider: "entra", subject: "alice-oid" });
const MAY_CHOOSE_ME = new Set([ALICE.subject]);

registerIdentity({ id: "cluster", label: "As Cluster", description: "The cluster's identity.", provider: ambientProvider(), default: true,
    policy: { sharing: "allowed" } });
registerIdentity({ id: "user", label: "As Me", description: "Your own sign-in.", provider: ownerTokenBrokerProvider(),
    policy: { ownerBound: true, sharing: "private", canBind: (principal) => MAY_CHOOSE_ME.has(principal?.subject) } });
// Surface-dependent: a deployment rule that reads the surface must give the same answer on both sides.
registerIdentity({ id: "portal-only", label: "Portal", description: "Portal-only identity.", provider: ambientProvider(),
    policy: { canBind: (_principal, ctx) => ctx?.surface === "portal" } });
declareNoInteractionPolicy();
const { PortalRuntime } = await import("../../../web/runtime.js");

/** An auth context built the way the Entra provider builds it after the token verified. */
function entra(claims) {
    const payload = { oid: ALICE.subject, tid: "tenant", ...claims };
    return { principal: stampClientRestriction(normalizeEntraPrincipal(payload), payload, ENV), authorization: { allowed: true, role: "user" } };
}
// `pilotswarm auth login` acquires a delegated token with the portal's own public client (mcp/src/auth.ts:95-99).
const PERSON = () => entra({ azp: PORTAL_CLIENT, scp: "access_as_user" });
// A service principal's app-only token (client credentials): roles, no scp. Its client is not on the restricted list.
const APP_ONLY = () => entra({ azp: OTHER_SERVICE_CLIENT, roles: ["user"], idtyp: "app" });
// The MCP server's static PILOTSWARM_API_TOKEN: its app registration is on the restricted list.
const MCP_SERVICE = () => entra({ azp: MCP_SERVICE_CLIENT, roles: ["user"] });
// Section M: the same delegated claims as PERSON over a static MCP connection, which sends x-pilotswarm-non-personal and
// which the portal honours (authenticateToken) only to restrict.
const STATIC_SAME_CLAIMS = () => {
    const auth = PERSON();
    honourNonPersonalRequest(auth.principal, { headers: { [NON_PERSONAL_HEADER]: "1" } });
    return auth;
};

function portal() {
    const runtime = new PortalRuntime({ store: "sqlite::memory:", mode: "local" });
    runtime.start = async () => {};
    runtime._recordAudit = () => {};
    runtime._runAsMeWorkerFence = async () => ({ ok: true });
    const writes = [];
    // The writer's view carries the bound identity (as the host transport's does).
    runtime.transport.createSession = async (opts) => { writes.push(opts); return { sessionId: "s1", ...(opts?.identityId ? { identityId: opts.identityId } : {}) }; };
    runtime.transport.createSessionForAgent = async (_name, opts) => { writes.push(opts); return { sessionId: "s2", ...(opts?.identityId ? { identityId: opts.identityId } : {}) }; };
    runtime.transport.createSessionForWorkflow = async (_ref, opts) => { writes.push(opts); return { sessionId: "s3" }; };
    return { runtime, writes };
}

/** A Web API client of the portal for one caller (web-client.ts:85-86 and the create ops, over the runtime). */
function webClient(runtime, auth) {
    const handle = (sessionId) => ({ sessionId, send: async () => {} });
    return {
        listBindableIdentities: () => runtime.call("listBindableIdentities", {}, auth),
        // START-ID: like the web client, an explicit identity goes only on the named create operation.
        createSession: async (opts) => handle((await runtime.call(opts?.identity !== undefined ? "createSessionWithIdentity" : "createSession", opts, auth)).sessionId),
        createSessionForAgent: async (agentName, opts) => handle((await runtime.call(opts?.identity !== undefined ? "createSessionForAgentWithIdentity" : "createSessionForAgent", { agentName, ...opts }, auth)).sessionId),
    };
}

/** The MCP session tools on a context; direct mode records what reaches the SDK client. */
function mcpTools({ webMode, client, personalCaller = null }) {
    const handlers = new Map();
    const mgmt = { getSession: async () => null, renameSession: async () => {} };
    registerSessionTools({ registerTool: (name, _spec, handler) => handlers.set(name, handler) },
        { webMode, identityCaller: false, client, mgmt, personalCaller, ...(personalCaller ? { personalAccountKey: "alice-oid.tenant", credentialAccountKey: async () => "alice-oid.tenant" } : {}), registeredAgents: [], systemAgentIds: new Set() });
    const json = (result) => {
        assert.notEqual(result?.isError, true, JSON.stringify(result));
        return JSON.parse(result.content[0].text);
    };
    return {
        list: async () => json(await handlers.get("list_bindable_identities")({}, {})),
        create: async (args) => json(await handlers.get("create_session")(args, {})),
    };
}

function directClient() {
    const writes = [];
    return { writes, client: { createSession: async (opts) => { writes.push(opts.identityBindContext ?? { surface: "sdk", route: "generic" }); return { sessionId: "d1", send: async () => {} }; } } };
}

const choices = (rows) => rows.filter((row) => row.available !== false).map((row) => [row.id, row.description ?? row.label]);
const agentTool = (record, current) => listLogicalIdentities({ owner: ALICE, currentIdentityId: current, pickerContext: storedPickerContext(record) });

/**
 * Each caller kind: its own picker, and the record a root it creates stores (the create stamp, then the writer's
 * projection). `person` is what the rule says for that caller kind.
 */
const MODES = [
    { mode: "portal, person signed in", person: true, async picker() { const { runtime } = portal(); return choices((await runtime.call("listBindableIdentities", {}, PERSON())).identities); },
        async record(identityId) { const { runtime, writes } = portal(); await runtime.call("createSession", { identityId }, PERSON()); return rootBindRecord(writes[0].identityBindContext); } },
    { mode: "portal, app-only service token", person: false, async picker() { const { runtime } = portal(); return choices((await runtime.call("listBindableIdentities", {}, APP_ONLY())).identities); },
        async record() { const { runtime, writes } = portal(); await runtime.call("createSession", { identityId: "cluster" }, APP_ONLY()); return rootBindRecord(writes[0].identityBindContext); } },
    { mode: "SDK in Web API mode, person signed in", person: true, async picker() { const { runtime } = portal(); return choices((await webClient(runtime, PERSON()).listBindableIdentities()).identities); },
        async record(identityId) { const { runtime, writes } = portal(); await webClient(runtime, PERSON()).createSession({ identityId }); return rootBindRecord(writes[0].identityBindContext); } },
    // Section M: a personal pilotswarm auth login over stdio, confirmed by /auth/me (mcpPersonalMode's personalCaller).
    { mode: "MCP in Web API mode, personal login", person: true, async picker() { const { runtime } = portal(); return choices((await mcpTools({ webMode: true, client: webClient(runtime, PERSON()), personalCaller: ALICE }).list()).identities); },
        async record(identityId) { const { runtime, writes } = portal(); await mcpTools({ webMode: true, client: webClient(runtime, PERSON()), personalCaller: ALICE }).create({ identity_id: identityId }); return rootBindRecord(writes[0].identityBindContext); } },
    // The same delegated claims over a static credential: no As Me listed, and an ordinary root it creates is not personal.
    { mode: "MCP in Web API mode, static credential with the same delegated claims", person: false, async picker() { const { runtime } = portal(); return choices((await mcpTools({ webMode: true, client: webClient(runtime, STATIC_SAME_CLAIMS()) }).list()).identities); },
        async record() { const { runtime, writes } = portal(); await mcpTools({ webMode: true, client: webClient(runtime, STATIC_SAME_CLAIMS()) }).create({ identity_id: "cluster" }); return rootBindRecord(writes[0].identityBindContext); } },
    { mode: "MCP in Web API mode, static service token", person: false, async picker() { const { runtime } = portal(); return choices((await mcpTools({ webMode: true, client: webClient(runtime, MCP_SERVICE()) }).list()).identities); },
        async record() { const { runtime, writes } = portal(); await mcpTools({ webMode: true, client: webClient(runtime, MCP_SERVICE()) }).create({ identity_id: "cluster" }); return rootBindRecord(writes[0].identityBindContext); } },
    { mode: "SDK direct-store, owner bound", person: false, async picker() { return choices((await new PilotSwarmManagementClient({ store: "postgres://unused.invalid/db" }).listBindableIdentities(ALICE)).identities); },
        // PilotSwarmClient.createSession's default context (client.ts) for a direct-store root.
        async record() { return rootBindRecord({ surface: "sdk", route: "generic" }); } },
    { mode: "MCP direct-store", person: false, async picker() { return choices((await mcpTools({ webMode: false, client: directClient().client }).list()).identities); },
        async record() { const direct = directClient(); await mcpTools({ webMode: false, client: direct.client }).create({ identity_id: "cluster" }); return rootBindRecord(direct.writes[0]); } },
];

for (const m of MODES) {
    test(`REQ16 parity, ${m.mode}: the agent tool lists exactly this caller kind's picker; As Me ${m.person ? "shown" : "hidden"}`, async () => {
        MAY_CHOOSE_ME.clear(); MAY_CHOOSE_ME.add(ALICE.subject);
        const picker = await m.picker();
        assert.equal(picker.some(([id]) => id === "user"), m.person, `the ${m.mode} picker`);
        const record = await m.record(m.person ? "user" : "cluster");
        assert.equal(record.personSignedIn, m.person, `the stored record of a root ${m.mode} created`);
        const current = m.person ? "user" : "cluster";
        const answer = agentTool(record, current);
        assert.deepEqual(answer.selectable, picker, "same choices, same order");
        assert.deepEqual(answer.current[0], current);
        if (m.person) {
            // The owner lost As Me: the picker drops it, the tool keeps it as current only.
            MAY_CHOOSE_ME.clear();
            const revoked = agentTool(record, "user");
            assert.deepEqual(revoked.selectable, await m.picker());
            assert.ok(!revoked.selectable.some(([id]) => id === "user"));
            assert.deepEqual(revoked.current, ["user", "Your own sign-in."]);
        }
    });
}

test("REQ16 section M: the static path cannot create As Me even naming it, and the personal path can; same claims", async () => {
    MAY_CHOOSE_ME.clear(); MAY_CHOOSE_ME.add(ALICE.subject);
    const fixed = portal();
    const refused = await handlersOf({ webMode: true, client: webClient(fixed.runtime, STATIC_SAME_CLAIMS()) }).create({ identity_id: "user" });
    assert.equal(refused?.isError, true, JSON.stringify(refused));
    assert.deepEqual(fixed.writes, [], "nothing written");
    const own = portal();
    await mcpTools({ webMode: true, client: webClient(own.runtime, PERSON()), personalCaller: ALICE }).create({ identity_id: "user" });
    assert.equal(own.writes.length, 1);
    assert.deepEqual(rootBindRecord(own.writes[0].identityBindContext), { surface: "portal", personSignedIn: true });
});

/** The raw MCP tool results (errors included). */
function handlersOf({ webMode, client, personalCaller = null }) {
    const handlers = new Map();
    registerSessionTools({ registerTool: (name, _spec, handler) => handlers.set(name, handler) },
        { webMode, identityCaller: false, client, mgmt: { getSession: async () => null, renameSession: async () => {} }, personalCaller, registeredAgents: [], systemAgentIds: new Set() });
    return { create: (args) => handlers.get("create_session")(args, {}), list: () => handlers.get("list_bindable_identities")({}, {}) };
}
