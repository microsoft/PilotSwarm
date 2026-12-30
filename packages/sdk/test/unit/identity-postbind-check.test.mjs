/**
 * START-ID (item 6), T16 core: the writer's post-bind check before any dispatch, on the existing create path, so it
 * carries over to the named create operations. A named-agent create that asked for an identity reads the bound row
 * back after the atomic bind and compares it with the requested name; on a mismatch or an unreadable row (only a
 * defect can cause either) it answers 503 IDENTITY_BIND_CHECK_UNAVAILABLE with no metadata update, no initial prompt
 * and no dispatch. Omission is not checked (the default is what omission asks for).
 *
 * Run: node --test test/unit/identity-postbind-check.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { PilotSwarmClient, PilotSwarmSession } from "../../dist/client.js";
import {
    registerIdentity, declareNoInteractionPolicy, sealIdentityRegistry, resetIdentityRegistryForTests, ambientProvider,
} from "../../dist/identity-registry.js";
import { NO_SANDBOX } from "../helpers/no-sandbox-catalog.mjs";

function deployment(t) {
    resetIdentityRegistryForTests();
    t.after(resetIdentityRegistryForTests);
    registerIdentity({ id: "cluster", label: "As Cluster", provider: ambientProvider(), default: true, policy: { sharing: "allowed" } });
    registerIdentity({ id: "work", label: "Work", provider: ambientProvider(), policy: { sharing: "allowed" } });
    declareNoInteractionPolicy();
    return sealIdentityRegistry({ env: process.env });
}

/** A catalog whose bound row reads back as `bound` (a defect seam: the writer bound something other than asked). */
function catalog({ bound, readable = true }) {
    const writes = [];
    const updates = [];
    return {
        writes, updates,
        identitySchemaAvailable: () => true,
        identityTokenStore() { throw new Error("no token store read"); },
        ...NO_SANDBOX,
        async createSession(id, opts) { writes.push({ id, opts }); },
        async getSession() { return null; },
        async getSessionCreationConfig() { return null; },
        async getSessionIdentity(id) {
            if (!readable) throw new Error("catalog unavailable");
            return { mode: "default", provider: null, subject: null, rootSessionId: id, identity: bound };
        },
        async updateSession(id, patch) { updates.push({ id, patch }); },
        async recordEvents() {},
    };
}

function client(cat) {
    const c = new PilotSwarmClient({});
    c.config.allowedAgentNames = ["reader"];
    c._catalog = cat;
    return c;
}

function spySends(t) {
    const sends = [];
    const original = PilotSwarmSession.prototype.send;
    PilotSwarmSession.prototype.send = async function (...a) { sends.push([this.sessionId, ...a]); };
    t.after(() => { PilotSwarmSession.prototype.send = original; });
    return sends;
}

test("T16 a named-agent create whose bound row differs from the requested name: 503, no metadata update, no initial prompt, no dispatch", async (t) => {
    deployment(t);
    const sends = spySends(t);
    for (const [label, cat] of [["a different identity", catalog({ bound: "cluster" })], ["no identity", catalog({ bound: null })], ["unreadable", catalog({ bound: "work", readable: false })]]) {
        let thrown = null;
        try { await client(cat).createSessionForAgent("reader", { identityId: "work", initialPrompt: "kick off", title: "T" }); } catch (error) { thrown = error; }
        assert.deepEqual({ code: thrown?.code, status: thrown?.status, message: thrown?.message },
            { code: "IDENTITY_BIND_CHECK_UNAVAILABLE", status: 503, message: "Identity selection is temporarily unavailable." }, label);
        assert.equal(cat.writes.length, 1, `${label}: the root was written once (the atomic bind), never again`);
        assert.deepEqual(cat.updates, [], `${label}: no metadata update`);
        assert.deepEqual(sends, [], `${label}: no initial prompt, nothing dispatched`);
    }
});

test("T16 control: the bound row matches the requested name, so the metadata and the initial prompt follow; omission is not checked", async (t) => {
    deployment(t);
    const sends = spySends(t);
    const ok = catalog({ bound: "work" });
    await client(ok).createSessionForAgent("reader", { identityId: "work", initialPrompt: "kick off" });
    assert.equal(ok.updates.length, 1);
    assert.equal(sends.length, 1);
    const omitted = catalog({ bound: "cluster", readable: false });
    await client(omitted).createSessionForAgent("reader", { initialPrompt: "kick off" });
    assert.equal(omitted.updates.length, 1);
    assert.equal(sends.length, 2);
});
