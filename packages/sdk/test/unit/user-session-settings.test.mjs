/**
 * The retired deployment settings for what Run-as-me (user-mode) sessions may use (PILOTSWARM_USER_SESSION_*: now refused
 * at startup, ASME-DELEAK Q5), and the one interaction check an interaction rule passes its setting to.
 *
 * Run: node --test test/unit/user-session-settings.test.mjs
 */

import { setRunAsMeInteraction, useRunAsMeRegistry } from "../helpers/identity-registry.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import * as sdk from "../../dist/index.js";
import {
    IDENTITY_SESSION_DENIED,
    PilotSwarmWorker,
    USER_SESSION_SETTINGS_RETIRED,
    assertNoUserSessionSettings,
    checkSessionInteraction,
    filterIdentityVisibleSessions,
    sessionInteractionPermits,
} from "../../dist/index.js";
import { sendInternalSessionMessage, replyInternalSessionMessage, resetSessionMessageRateLimitsForTests } from "../../dist/session-messages.js";
import { createArtifactTools } from "../../dist/artifact-tools.js";
import { createFactTools } from "../../dist/facts-tools.js";
import { createCanvasOperations } from "../../dist/canvas-operations.js";
import { createInspectTools } from "../../dist/inspect-tools.js";
import { deploymentStepKindPolicy, workflowStepKindPolicyFromEnv } from "../../dist/workflow/step-kind-policy.js";

// alice's user tree (ua-root > ua-child), bob's user root, a managed tree (m-root > m-child), and alice's own managed root.
const ROWS = {
    "ua-root": { parent: null, root: "ua-root", mode: "user", provider: "dev", subject: "alice" },
    "ua-child": { parent: "ua-root", root: "ua-root", mode: "user", provider: "dev", subject: "alice" },
    "ub-root": { parent: null, root: "ub-root", mode: "user", provider: "dev", subject: "bob" },
    "m-root": { parent: null, root: "m-root", mode: "default", provider: null, subject: null },
    "m-child": { parent: "m-root", root: "m-root", mode: "default", provider: null, subject: null },
    "m-alice": { parent: null, root: "m-alice", mode: "default", provider: "dev", subject: "alice" },
};
// Each row names the identity its mode stood for, with that identity's built-in provider pin.
const PIN = { user: "owner-token-broker", default: "ambient" };
const identityOf = (id) => {
    const r = ROWS[id];
    return r ? { mode: r.mode, provider: r.provider, subject: r.subject, rootSessionId: r.root, identity: r.mode, binding: PIN[r.mode] } : null;
};
function fakeCatalog() {
    const calls = [];
    return {
        calls,
        async getSessionIdentity(id) { return identityOf(id); },
        async getSessionIdentities(ids) { return new Map(ids.filter((id) => ROWS[id]).map((id) => [id, identityOf(id)])); },
        async getSession(id) {
            const r = ROWS[id];
            if (!r) return null;
            return {
                sessionId: id, parentSessionId: r.parent, rootSessionId: r.root, state: "running", sessionKind: "agent",
                isSystem: false, agentId: null, owner: r.subject ? { provider: r.provider, subject: r.subject } : null,
                identityMode: r.mode, identityId: r.mode, identityBinding: PIN[r.mode],
            };
        },
        async getDescendantSessionIds(id) { return Object.keys(ROWS).filter((k) => ROWS[k].parent === id); },
        async getSessionAccess(id) {
            const r = ROWS[id];
            return r ? { rootSessionId: r.root, isSystem: false, visibility: "private", viewerIsOwner: false, owner: null, viewerShareAccess: null, identityMode: r.mode } : null;
        },
        async getSessionEventsBefore(id) { calls.push(["getSessionEventsBefore", id]); return []; },
        async getSessionEvents(id) { calls.push(["getSessionEvents", id]); return []; },
        async recordEvents(id) { calls.push(["recordEvents", id]); },
    };
}
function fakeBlobStore() {
    const calls = [];
    const meta = (sessionId, filename) => ({ sessionId, filename, sizeBytes: 5, contentType: "text/plain", sha256: "0".repeat(64), uploadedAt: new Date().toISOString(), pinned: false });
    return {
        calls,
        async downloadArtifact(s, f) { calls.push(["downloadArtifact", s, f]); return { body: Buffer.from("<p>x</p>"), isBinary: false, contentType: "text/html", sizeBytes: 8 }; },
        async downloadArtifactText(s, f) { calls.push(["downloadArtifactText", s, f]); return "[]"; },
        async statArtifact(s, f) { calls.push(["statArtifact", s, f]); return meta(s, f); },
        async listArtifacts(s) { calls.push(["listArtifacts", s]); return []; },
        async copyArtifact(fs, ff, ts, tf) { calls.push(["copyArtifact", fs, ff, ts, tf]); return meta(ts, tf); },
        async uploadArtifact(s, f) { calls.push(["uploadArtifact", s, f]); return meta(s, f); },
    };
}
async function outcome(fn) {
    try { return { value: await fn() }; } catch (error) { return { error }; }
}
const refusedText = (o) => {
    if (o.error) return String(o.error.code || "") + " " + String(o.error.message);
    const v = o.value;
    return typeof v === "string" ? v : JSON.stringify(v ?? null);
};
const isRefused = (o) => /IDENTITY_SESSION|identity session/i.test(refusedText(o));
const byName = (tools) => Object.fromEntries(tools.map((t) => [t.name, t]));

const ISOLATED = Object.freeze({ interaction: "isolated" });
const OPEN = Object.freeze({ interaction: "open" });

/** Run fn with the registered rule's interaction set to `settings` (the helper's rule), then back to the registration's. */
async function withSettings(settings, fn) {
    useRunAsMeRegistry();
    setRunAsMeInteraction(settings.interaction);
    try { return await fn(); } finally { setRunAsMeInteraction(null); useRunAsMeRegistry(); }
}

// The cross-binding pairs: managed -> user, user -> managed (the same person's managed session too), user A -> user B.
const CROSS = [["m-root", "ua-root"], ["m-alice", "ua-child"], ["ua-child", "m-root"], ["ua-root", "m-alice"], ["ua-root", "ub-root"], ["ub-root", "ua-child"]];
// Rule F3 (WO-457-IDENTITY-MODEL): only its owner drives an owner-bound tree, whatever the setting. In every CROSS pair
// whose target is a user tree the caller is not that tree's owner (a managed session never is), so "open" no longer
// lets it send, reply, message, control or write there; reading ("see") still follows the setting.
const drivesOwnerBound = (to) => ROWS[to].mode === "user";

const RETIRED_NAMES = ["PILOTSWARM_USER_SESSION_INTERACTION", "PILOTSWARM_USER_SESSION_WORKFLOWS", "PILOTSWARM_USER_SESSION_CANVAS",
    "PILOTSWARM_USER_SESSION_CANVAS_SCRIPTS", "PILOTSWARM_USER_SESSION_CANVAS_KV", "PILOTSWARM_USER_SESSION_CANVAS_APPS",
    "PILOTSWARM_USER_SESSION_FACTS", "PILOTSWARM_USER_SESSION_STEP_KINDS", "PILOTSWARM_USER_SESSION_INTERACTIONS"];
const retired = (name) => (e) => e.code === USER_SESSION_SETTINGS_RETIRED && e.message.startsWith(`${USER_SESSION_SETTINGS_RETIRED}:`)
    && e.message.includes(name);

test("U01 the settings and their parser are gone: no defaults, no parser, no process-wide settings", () => {
    for (const name of ["DEFAULT_USER_SESSION_SETTINGS", "USER_SESSION_SETTING_VARIABLES", "parseUserSessionSettings",
        "configureUserSessionSettings", "userSessionSettings", "USER_SESSION_SETTINGS_INVALID"]) {
        assert.equal(sdk[name], undefined, name);
    }
});

test("U02 every former setting and its option are refused, by name, whatever the value; another prefix is not", () => {
    for (const name of RETIRED_NAMES) {
        for (const value of ["isolated", "false", "FALSE", "on", "", "shared"]) {
            assert.throws(() => assertNoUserSessionSettings({ [name]: value }), retired(name), `${name}=${value}`);
        }
    }
    for (const option of [{ workflows: true }, { interaction: "open" }, { facts: true }, { stepKinds: ["script"] }, {}]) {
        assert.throws(() => assertNoUserSessionSettings({}, { userSessionSettings: option }), retired("userSessionSettings"), JSON.stringify(option));
    }
});

test("U03 a bad value, an unknown PILOTSWARM_USER_SESSION_ variable, or an unknown option key still fails (now as retired)", () => {
    const bad = [
        [{ PILOTSWARM_USER_SESSION_INTERACTION: "shared" }],
        [{ PILOTSWARM_USER_SESSION_WORKFLOWS: "yes" }],
        [{ PILOTSWARM_USER_SESSION_WORKFLOWS: "" }],
        [{ PILOTSWARM_USER_SESSION_CANVAS: "1" }],
        [{ PILOTSWARM_USER_SESSION_CANVAS_SCRIPTS: "on" }],
        [{ PILOTSWARM_USER_SESSION_FACTS: "true" }],
        [{ PILOTSWARM_USER_SESSION_INTERACTIONS: "open" }],
        [{}, { facts: true }],
        [{}, { interaction: "everyone" }],
        [{}, { stepKinds: 7 }],
        [{}, { stepKinds: ["script", "agent"] }],
    ];
    for (const [env, options] of bad) {
        assert.throws(() => assertNoUserSessionSettings(env, options ? { userSessionSettings: options } : undefined),
            (e) => e.code === USER_SESSION_SETTINGS_RETIRED && e.message.startsWith(`${USER_SESSION_SETTINGS_RETIRED}:`), JSON.stringify([env, options]));
    }
    // Other prefixes are not this module's business.
    assertNoUserSessionSettings({ PILOTSWARM_USER_SESSIONS: "x", PILOTSWARM_IDENTITY_SESSIONS: "1" });
});

test("U04 with no setting the process starts; any setting fails the seal and the worker constructor, with or without Run-as-me", () => {
    const saved = { ...process.env };
    try {
        for (const k of Object.keys(process.env)) if (k.startsWith("PILOTSWARM_USER_SESSION_")) delete process.env[k];
        useRunAsMeRegistry(false);
        assert.deepEqual(sdk.identityRegistry().ids(), ["default"]);
        for (const runAsMe of [false, true]) {
            useRunAsMeRegistry(runAsMe);
            process.env.PILOTSWARM_USER_SESSION_INTERACTION = "sometimes";
            assert.throws(() => sdk.identityRegistry(), retired("PILOTSWARM_USER_SESSION_INTERACTION"), `seal, Run-as-me ${runAsMe}`);
            assert.throws(() => new PilotSwarmWorker({ store: "postgres://127.0.0.1:1/none" }),
                (e) => /USER_SESSION_SETTINGS_RETIRED/.test(String(e?.message)) && !String(e?.message).includes("sometimes"));
            delete process.env.PILOTSWARM_USER_SESSION_INTERACTION;
        }
        assert.throws(() => new PilotSwarmWorker({ store: "postgres://127.0.0.1:1/none", userSessionSettings: { canvas: "maybe" } }),
            (e) => /USER_SESSION_SETTINGS_RETIRED/.test(String(e?.message)) && !String(e?.message).includes("maybe"));
    } finally {
        for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
        Object.assign(process.env, saved);
        useRunAsMeRegistry(false);
    }
});

test("U05 the rule: isolated refuses every binding difference, open allows it; same tree and managed pairs always allowed", () => {
    const p = (id) => ({ identityMode: ROWS[id].mode, identity: { provider: ROWS[id].provider, subject: ROWS[id].subject }, rootSessionId: ROWS[id].root });
    for (const [a, b] of CROSS) {
        assert.equal(sessionInteractionPermits(p(a), p(b), ISOLATED), false, `${a} -> ${b} isolated`);
        assert.equal(sessionInteractionPermits(p(a), p(b), OPEN), true, `${a} -> ${b} open`);
    }
    for (const s of [ISOLATED, OPEN]) {
        assert.equal(sessionInteractionPermits(p("ua-child"), p("ua-root"), s), true);
        assert.equal(sessionInteractionPermits(p("m-root"), p("m-alice"), s), true);
        // An unknown or malformed side permits nothing, even open.
        assert.equal(sessionInteractionPermits({ identityMode: null }, p("m-root"), s), false);
        assert.equal(sessionInteractionPermits({ identityMode: "user", identity: null, rootSessionId: "ua-root" }, p("ua-root"), s), false);
        assert.equal(sessionInteractionPermits({ identityMode: "user", identity: { provider: "dev", subject: "alice" }, rootSessionId: "" }, p("m-root"), s), false);
    }
});

test("U06 send_session_message and replies across trees: refused in both settings when a user tree is on either side (row 10: only default -> default crosses trees)", async () => {
    for (const [settings, allowed] of [[ISOLATED, false], [OPEN, false]]) {
        await withSettings(settings, async () => {
            const enqueued = [];
            const runtime = {
                catalog: fakeCatalog(),
                duroxideClient: { async getStatus() { return { status: "Running" }; }, async getInstanceInfo() { return { orchestrationVersion: "1.0.90" }; },
                    async enqueueEvent(...args) { enqueued.push(args); } },
            };
            resetSessionMessageRateLimitsForTests();
            for (const [from, to] of CROSS) {
                const send = await outcome(() => sendInternalSessionMessage(runtime, { fromSessionId: from, toSessionId: to, subject: "s", body: "b" }));
                const reply = await outcome(() => replyInternalSessionMessage(runtime, { requestId: "r1", fromSessionId: from, toSessionId: to, body: "b" }));
                for (const [kind, o] of [["send", send], ["reply", reply]]) {
                    if (allowed && !drivesOwnerBound(to)) assert.ok(!o.error, `${settings.interaction} ${kind} ${from} -> ${to}: ${o.error?.message}`);
                    else assert.ok(isRefused(o), `${settings.interaction} ${kind} ${from} -> ${to} must be refused`);
                }
            }
            assert.equal(enqueued.length, allowed ? CROSS.filter(([, to]) => !drivesOwnerBound(to)).length * 2 : 0);
            // Control: two default trees still message each other in both settings.
            const control = await outcome(() => sendInternalSessionMessage(runtime, { fromSessionId: "m-root", toSessionId: "m-alice", subject: "s", body: "b" }));
            assert.ok(!control.error, `${settings.interaction} m-root -> m-alice: ${control.error?.message}`);
        });
    }
});

test("U07 message_agent and session control across trees: refused when isolated, allowed when open unless they drive another owner's tree", async () => {
    for (const action of ["message_agent", "Session control"]) {
        for (const [a, b] of CROSS) {
            // The registered rule reads the process setting (the per-call settings override went with the transitional rule).
            await withSettings(ISOLATED, () => assert.rejects(checkSessionInteraction(fakeCatalog(), a, b, { action, failClosed: true }),
                { code: IDENTITY_SESSION_DENIED }, `${action} ${a} -> ${b}`));
            const open = () => withSettings(OPEN, () => checkSessionInteraction(fakeCatalog(), a, b, { action, failClosed: true }));
            if (drivesOwnerBound(b)) await assert.rejects(open(), { code: IDENTITY_SESSION_DENIED }, `open ${action} ${a} -> ${b}`);
            else await open();
        }
        await withSettings(ISOLATED, () => checkSessionInteraction(fakeCatalog(), "ua-root", "ua-child", { action, failClosed: true }));
    }
});

test("U08 direct contact as a principal: open lets a managed caller see, never drive, a user tree; only its owner may reach it without a session", async () => {
    const access = (provider, subject, sessionId) => ({ access: { owner: { provider, subject }, ...(sessionId ? { sessionId } : {}) } });
    await withSettings(ISOLATED, () => assert.rejects(checkSessionInteraction(fakeCatalog(), access("dev", "carol", "m-root"), "ua-root"), { code: IDENTITY_SESSION_DENIED }));
    await withSettings(OPEN, () => checkSessionInteraction(fakeCatalog(), access("dev", "carol", "m-root"), "ua-root", { kind: "see" }));
    await withSettings(OPEN, () => assert.rejects(checkSessionInteraction(fakeCatalog(), access("dev", "carol", "m-root"), "ua-root"), { code: IDENTITY_SESSION_DENIED }));
    for (const s of [ISOLATED, OPEN]) await withSettings(s, () => checkSessionInteraction(fakeCatalog(), access("dev", "alice"), "ua-root"));
});

test("U09 artifacts, facts, canvas and inspect across trees: refused when isolated, allowed when open", async () => {
    for (const [settings, allowed] of [[ISOLATED, false], [OPEN, true]]) {
        await withSettings(settings, async () => {
            const check = (o, what) => {
                if (allowed) assert.ok(!isRefused(o), `${settings.interaction} ${what}: ${refusedText(o).slice(0, 200)}`);
                else assert.ok(isRefused(o), `${settings.interaction} ${what} must be refused`);
            };
            for (const [from, to] of CROSS) {
                const blob = fakeBlobStore();
                const art = byName(createArtifactTools({ blobStore: blob, catalog: fakeCatalog() }));
                check(await outcome(() => art.read_artifact.handler({ sessionId: to, filename: "a.md" }, { durableSessionId: from })), `read_artifact ${from} -> ${to}`);
                check(await outcome(() => art.list_artifacts.handler({ sessionId: to }, { durableSessionId: from })), `list_artifacts ${from} -> ${to}`);

                const factStore = { async storeFact(i) { const a = Array.isArray(i) ? i : [i]; return { stored: a.length, facts: [] }; } };
                const facts = byName(createFactTools({ factStore, artifactStore: fakeBlobStore(), catalog: fakeCatalog(), agentIdentity: "t" }));
                check(await outcome(() => facts.bulk_store_facts.handler({ from: { filename: "f.json", session_id: to } }, { sessionId: from })), `bulk_store_facts ${from} -> ${to}`);

                const ops = createCanvasOperations({ catalog: fakeCatalog(), artifactStore: fakeBlobStore(), factStore: null, writerSessionId: from, workerNodeId: "w1", agentIdentity: null, mode: "agent" });
                const drawn = await outcome(() => ops.drawCanvas({ fromArtifact: { sessionId: to, filename: "page.html" } }));
                // A Run-as-me canvas draws only its own artifacts, whatever the setting; a managed writer follows the setting,
                // except that it never writes into a user tree (F3).
                if (ROWS[from].mode === "user") assert.match(refusedText(drawn), /draws only its own artifacts/, `drawCanvas ${from} -> ${to}`);
                else if (drivesOwnerBound(to)) assert.ok(isRefused(drawn), `drawCanvas fromArtifact ${from} -> ${to} must be refused`);
                else check(drawn, `drawCanvas fromArtifact ${from} -> ${to}`);

                const catalog = fakeCatalog();
                const inspect = byName(createInspectTools({ catalog, agentIdentity: "agent-tuner", resolveViewer: () => ({ provider: "", subject: "", isAdmin: true, isSystemPrincipal: true }) }));
                const res = await outcome(() => inspect.read_agent_events.handler({ agent_id: to }, { sessionId: from }));
                const inspectRefused = Boolean(res.error) || /identity/i.test(String(res.value?.error ?? ""));
                assert.equal(inspectRefused, !allowed, `${settings.interaction} read_agent_events ${from} -> ${to}: ${refusedText(res).slice(0, 200)}`);
            }
        });
    }
});

test("U10 list_sessions visibility follows the setting", async () => {
    const rows = Object.keys(ROWS).map((id) => ({ sessionId: id, rootSessionId: ROWS[id].root, identityMode: ROWS[id].mode,
        identityId: ROWS[id].mode, identityBinding: PIN[ROWS[id].mode] }));
    // The registered rule reads the process setting (the per-call settings override went with the transitional rule).
    const ids = (caller, s) => withSettings(s, () => filterIdentityVisibleSessions(rows, caller).map((r) => r.sessionId).sort());
    assert.deepEqual(await ids(identityOf("m-root"), ISOLATED), ["m-alice", "m-child", "m-root"]);
    assert.deepEqual(await ids(identityOf("ua-child"), ISOLATED), ["ua-child", "ua-root"]);
    assert.deepEqual(await ids(identityOf("ua-child"), OPEN), Object.keys(ROWS).sort());
    assert.deepEqual(await ids(identityOf("m-root"), OPEN), Object.keys(ROWS).sort());
});

