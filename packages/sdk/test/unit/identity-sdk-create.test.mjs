/**
 * START-ID (item 6): the in-process SDK's `identity` option (PilotSwarmClient.createSession and createSessionForAgent).
 * The selector is read first, on the options as given: the retired identityMode is refused by presence, `identity` with
 * the deprecated identityId is a conflict, a malformed name is refused, all before any catalog write. An explicit name
 * is literal ("default" is the registration named default); omission binds the configured default. Trusted in-process
 * keys (owner, identityBindContext, identityAccess) stay allowed.
 *
 * Run: node --test test/unit/identity-sdk-create.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { PilotSwarmClient } from "../../dist/client.js";
import {
    registerIdentity, declareNoInteractionPolicy, sealIdentityRegistry, resetIdentityRegistryForTests, ambientProvider,
    ownerTokenBrokerProvider,
} from "../../dist/identity-registry.js";
import { IdentitySessionError } from "../../dist/identity-sessions.js";
import { NO_SANDBOX } from "../helpers/no-sandbox-catalog.mjs";

function deployment(t) {
    resetIdentityRegistryForTests();
    t.after(resetIdentityRegistryForTests);
    // The configured default ("cluster") and a registration literally named "default" differ on purpose.
    registerIdentity({ id: "cluster", label: "As Cluster", provider: ambientProvider(), default: true, policy: { sharing: "allowed" } });
    registerIdentity({ id: "default", label: "Literal default", provider: ambientProvider(), policy: { sharing: "allowed" } });
    registerIdentity({ id: "work", label: "Work", provider: ambientProvider(), policy: { sharing: "allowed" } });
    declareNoInteractionPolicy();
    return sealIdentityRegistry({ env: process.env });
}

function catalog() {
    const writes = [];
    return {
        writes,
        identitySchemaAvailable: () => true,
        identityTokenStore() { throw new Error("no token store read"); },
        ...NO_SANDBOX,
        async createSession(id, opts) { writes.push({ id, opts }); },
        async getSession() { return null; },
        async getSessionCreationConfig() { return null; },
        async getSessionIdentity(id) {
            const row = writes.find((w) => w.id === id);
            return { mode: "default", provider: null, subject: null, rootSessionId: id, identity: row?.opts?.identityId ?? null };
        },
        async updateSession() {},
        async recordEvents() {},
    };
}

function client(cat) {
    const c = new PilotSwarmClient({});
    c.config.allowedAgentNames = ["reader"];
    c._catalog = cat;
    return c;
}

const owner = { provider: "entra", subject: "alice" };
const create = {
    createSession: (c, sel) => c.createSession({ owner, ...sel }),
    createSessionForAgent: (c, sel) => c.createSessionForAgent("reader", { owner, ...sel }),
};

async function refusal(promise) {
    try { await promise; } catch (error) { return { code: error.code, status: error.status, message: error.message, fix: error.fix }; }
    return null;
}

test("SDK create: the retired identityMode is refused by presence, before any catalog write (any value, undefined too)", async (t) => {
    deployment(t);
    for (const [name, make] of Object.entries(create)) {
        for (const value of ["user", "default", undefined]) {
            const cat = catalog();
            const got = await refusal(make(client(cat), { identityMode: value }));
            assert.deepEqual(got, { code: "IDENTITY_SELECTOR_INVALID", status: 400, message: "identityMode is not supported.", fix: "Send identity instead." }, `${name} ${value}`);
            assert.deepEqual(cat.writes, [], `${name}: nothing written`);
        }
    }
});

test("SDK create: identity with identityId is a conflict; a malformed name is refused; nothing written", async (t) => {
    deployment(t);
    for (const [name, make] of Object.entries(create)) {
        for (const [sel, code] of [
            [{ identity: "work", identityId: "work" }, "IDENTITY_SELECTOR_CONFLICT"],
            [{ identity: "Work" }, "IDENTITY_SELECTOR_INVALID"],
            [{ identity: null }, "IDENTITY_SELECTOR_INVALID"],
            [{ identity_mode: "user" }, "IDENTITY_SELECTOR_INVALID"],
        ]) {
            const cat = catalog();
            assert.equal((await refusal(make(client(cat), sel)))?.code, code, `${name} ${JSON.stringify(sel)}`);
            assert.deepEqual(cat.writes, [], `${name} ${JSON.stringify(sel)}: nothing written`);
        }
    }
});

test("SDK create: an explicit name binds literally ('default' is that registration); omission binds the configured default", async (t) => {
    deployment(t);
    for (const [name, make] of Object.entries(create)) {
        for (const [sel, bound] of [[{ identity: "work" }, "work"], [{ identity: "default" }, "default"], [{}, "cluster"], [{ identityId: "work" }, "work"]]) {
            const cat = catalog();
            await make(client(cat), sel);
            assert.equal(cat.writes.length, 1, `${name} ${JSON.stringify(sel)}`);
            assert.equal(cat.writes[0].opts.identityId, bound, `${name} ${JSON.stringify(sel)}`);
            assert.equal(Object.hasOwn(cat.writes[0].opts, "identityMode"), false, `${name}: no legacy mode written`);
        }
    }
});

test("SDK create, refusal order step 6: an owner-bound name with identity sessions off is the one generic 403 NOT_BINDABLE, never IDENTITY_SESSIONS_DISABLED; nothing written", async (t) => {
    resetIdentityRegistryForTests();
    t.after(resetIdentityRegistryForTests);
    registerIdentity({ id: "cluster", label: "As Cluster", provider: ambientProvider(), default: true, policy: { sharing: "allowed" } });
    registerIdentity({ id: "as-me", label: "As Me", provider: ownerTokenBrokerProvider(), policy: { ownerBound: true, sharing: "private" } });
    declareNoInteractionPolicy();
    sealIdentityRegistry({ env: {} });
    const generic = { code: "IDENTITY_NOT_BINDABLE", status: 403, message: "This identity is not available for binding.", fix: undefined };
    for (const [name, make] of Object.entries(create)) {
        // The platform signal from the catalog (a managed identity database): the client's own check.
        const managed = { ...catalog(), platformUsesManagedIdentity: true };
        assert.deepEqual(await refusal(make(client(managed), { identity: "as-me" })), generic, `${name}: catalog signal`);
        assert.deepEqual(managed.writes, [], `${name}: nothing written`);
        // The writer's own check (defense in depth) answers the same to the caller.
        const writer = catalog();
        writer.createSession = async () => { throw new IdentitySessionError("Create refused: identity sessions are disabled: managed identity.", "IDENTITY_SESSIONS_DISABLED", 403); };
        assert.deepEqual(await refusal(make(client(writer), { identity: "as-me" })), generic, `${name}: writer refusal`);
    }
});
