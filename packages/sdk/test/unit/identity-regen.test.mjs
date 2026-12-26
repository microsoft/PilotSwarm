// Item 17: a Run-as-me session regenerates on the same configured distillation path as any other session (the identity
// alone never forces the deterministic package). The distiller session is created in the session's own tree, private,
// for its owner; an unreadable identity still refuses (fail closed); the global deterministic switch still applies.
import test from "node:test";
import assert from "node:assert/strict";
import { registerActivities } from "../../dist/session-proxy.js";
import { runRegenDistill } from "../../dist/regen-worker.js";

const ALICE = { provider: "test", subject: "alice" };
const ROWS = {
    "ida-root": { root: "ida-root", mode: "user" },
    "ida-child": { root: "ida-root", mode: "user" },
    "m-alice": { root: "m-alice", mode: "default" },
};
const identityOf = (id) => {
    const r = ROWS[id];
    if (!r) return null;
    return { mode: r.mode, provider: r.mode === "user" ? ALICE.provider : null, subject: r.mode === "user" ? ALICE.subject : null, rootSessionId: r.root };
};
const catalog = (extra = {}) => ({
    getSessionIdentity: async (id) => identityOf(id),
    getSession: async () => null,
    getSessionEvents: async () => [],
    getSessionEventsBefore: async () => [],
    getDescendantSessionIds: async () => [],
    ...extra,
});

function spawnActivity(cat) {
    const handlers = new Map();
    const args = [{ registerActivity: (name, fn) => handlers.set(name, fn) }, { resolveModelSessionOptions: () => { throw new Error("no model lookup"); } }, null, undefined, cat];
    registerActivities(...args);
    return handlers.get("runRegenSpawnDistiller");
}
const ctx = { traceInfo() {}, traceWarn() {} };

test("REGEN-ID-1 a Run-as-me session goes on to the distiller spawn like a regular one (no identity fallback)", async () => {
    const run = spawnActivity(catalog());
    for (const sessionId of ["ida-root", "ida-child", "m-alice"]) {
        // No artifact store in this harness: reaching that check proves nothing before it fell back on the identity.
        await assert.rejects(run(ctx, { sessionId, epoch: 0, requestedMode: "llm", attemptId: "a1" }), /artifact store/, sessionId);
    }
});

test("REGEN-ID-1a the global deterministic switch still forces the deterministic package for every identity", async (t) => {
    const prev = process.env.PILOTSWARM_REGEN_DETERMINISTIC_ONLY;
    process.env.PILOTSWARM_REGEN_DETERMINISTIC_ONLY = "1";
    t.after(() => { if (prev === undefined) delete process.env.PILOTSWARM_REGEN_DETERMINISTIC_ONLY; else process.env.PILOTSWARM_REGEN_DETERMINISTIC_ONLY = prev; });
    const run = spawnActivity(catalog());
    const shapes = [];
    for (const sessionId of ["ida-root", "m-alice"]) {
        try { shapes.push(JSON.stringify(await run(ctx, { sessionId, epoch: 0, requestedMode: "llm", attemptId: "a1" }))); }
        catch (error) { shapes.push(String(error.message)); }
    }
    assert.equal(shapes[0], shapes[1], `the same answer for both identities: ${shapes.join(" | ")}`);
});

test("REGEN-ID-2 a regular session still goes on to the distiller spawn", async () => {
    const run = spawnActivity(catalog());
    // No artifact store in this harness: reaching that check proves the identity gate let it through.
    await assert.rejects(run(ctx, { sessionId: "m-alice", epoch: 0, requestedMode: "llm", attemptId: "a1" }), /artifact store/);
});

test("REGEN-ID-3 an unreadable identity refuses the spawn (fail closed)", async () => {
    const run = spawnActivity(catalog({ getSessionIdentity: async () => { throw new Error("cms down"); } }));
    await assert.rejects(run(ctx, { sessionId: "ida-root", epoch: 0, requestedMode: "llm", attemptId: "a1" }), /cms down/);
});

test("REGEN-ID-3a a legacy catalog without identity support is managed; supported unknown rows and modes refuse", async () => {
    const legacy = catalog({ getSessionIdentity: undefined });
    const runLegacy = spawnActivity(legacy);
    await assert.rejects(runLegacy(ctx, { sessionId: "missing", epoch: 0, requestedMode: "llm", attemptId: "a1" }), /artifact store/);
    const schemaOff = catalog({
        identitySchemaAvailable: () => false,
        getSessionIdentity: async () => { throw new Error("must not be called without identity schema"); },
    });
    const runSchemaOff = spawnActivity(schemaOff);
    await assert.rejects(runSchemaOff(ctx, { sessionId: "missing", epoch: 0, requestedMode: "llm", attemptId: "a1" }), /artifact store/);
    for (const cat of [
        catalog({ getSessionIdentity: async () => null }),
        catalog({ getSessionIdentity: async () => ({ mode: "unknown", rootSessionId: "missing" }) }),
    ]) {
        const run = spawnActivity(cat);
        await assert.rejects(run(ctx, { sessionId: "missing", epoch: 0, requestedMode: "llm", attemptId: "a1" }), /identity lookup unavailable|unknown session|unknown identity mode/i);
    }
});

function memoryStore() {
    const files = new Map();
    return {
        files,
        uploadArtifact: async (sid, name, body) => { files.set(`${sid}/${name}`, body); },
        downloadArtifact: async (sid, name) => ({ body: files.get(`${sid}/${name}`) }),
        artifactExists: async (sid, name) => files.has(`${sid}/${name}`),
        listArtifacts: async () => [],
    };
}

test("REGEN-ID-4 with the LLM distiller on, a Run-as-me session resolves the same distiller models as a regular one; no model falls back deterministically", async (t) => {
    const prev = process.env.PILOTSWARM_REGEN_LLM_DISTILLER;
    process.env.PILOTSWARM_REGEN_LLM_DISTILLER = "1";
    t.after(() => { if (prev === undefined) delete process.env.PILOTSWARM_REGEN_LLM_DISTILLER; else process.env.PILOTSWARM_REGEN_LLM_DISTILLER = prev; });
    const lookups = { "ida-child": [], "m-alice": [] };
    let current = null;
    const deps = { catalog: catalog(), artifactStore: memoryStore(), resolveModelOptions: (ref) => { lookups[current].push(ref ?? null); return null; }, trace() {} };
    for (const sessionId of ["ida-child", "m-alice"]) {
        current = sessionId;
        const out = await runRegenDistill(deps, { sessionId, epoch: 0, requestedMode: "llm", attemptId: `a-${sessionId}`, distillerModel: "azure-openai:distill-1", sessionModel: "azure-openai:chat-model" });
        assert.equal(out.distillerModel, "(fallback:no-model)", `${sessionId}: no model resolved, so the deterministic fallback (no other model)`);
    }
    assert.ok(lookups["ida-child"].length > 0, "an owner-bound session tries the configured distiller models");
    assert.deepEqual(lookups["ida-child"], lookups["m-alice"], "the same candidates, in the same order, for both identities");
});

test("REGEN-ID-4a the in-activity distiller refuses an unknown session before model lookup", async (t) => {
    const prev = process.env.PILOTSWARM_REGEN_LLM_DISTILLER;
    process.env.PILOTSWARM_REGEN_LLM_DISTILLER = "1";
    t.after(() => { if (prev === undefined) delete process.env.PILOTSWARM_REGEN_LLM_DISTILLER; else process.env.PILOTSWARM_REGEN_LLM_DISTILLER = prev; });
    let modelLookups = 0;
    const deps = {
        catalog: catalog({ getSessionIdentity: async () => null }), artifactStore: memoryStore(),
        resolveModelOptions: () => { modelLookups++; return null; }, trace() {},
    };
    await assert.rejects(runRegenDistill(deps, { sessionId: "missing", epoch: 0, requestedMode: "llm", attemptId: "a1" }), /unknown session/i);
    assert.equal(modelLookups, 0);
});

test("REGEN-ID-4b a custom catalog without identity support retains the managed distiller path", async (t) => {
    const prev = process.env.PILOTSWARM_REGEN_LLM_DISTILLER;
    process.env.PILOTSWARM_REGEN_LLM_DISTILLER = "1";
    t.after(() => { if (prev === undefined) delete process.env.PILOTSWARM_REGEN_LLM_DISTILLER; else process.env.PILOTSWARM_REGEN_LLM_DISTILLER = prev; });
    let modelLookups = 0;
    const legacy = catalog({ getSessionIdentity: undefined });
    const deps = {
        catalog: legacy, artifactStore: memoryStore(),
        resolveModelOptions: () => { modelLookups++; return null; }, trace() {},
    };
    await runRegenDistill(deps, { sessionId: "legacy-managed", epoch: 0, requestedMode: "llm", attemptId: "a1" });
    assert.ok(modelLookups > 0);
});

// ── Item 17 (plan rev 3 §3): every identity, the same distiller admission before any data leaves ──────────────────
// Three identities with the same owner: As Me ("ida-child"), default ("m-alice") and a third registered identity
// ("rd-root"). Before either path sends the transcript, the distiller model must be admitted for that session: a readable
// session row and a provider its owner may use (the set the session's own model list uses). A refused candidate is
// skipped, never swapped for a credential the owner does not have; when none is admitted nothing is sent. The only fake
// is the Copilot client at the provider edge, which records what would be sent and to which provider and model.
const ITEM17 = { "ida-child": "user", "m-alice": "default", "rd-root": "reader" };
const ownerRow = (id) => (id in ITEM17 || id === "ida-root" ? { sessionId: id, owner: ALICE, isSystem: false,
    ...(id === "ida-child" ? { parentSessionId: "ida-root" } : {}) } : null);
const eligibleCatalog = (extra = {}) => catalog({
    getSession: async (id) => ownerRow(id),
    getSessionIdentity: async (id) => (id === "rd-root" ? { identity: "reader", mode: "default", provider: null, subject: null, rootSessionId: "rd-root" } : identityOf(id)),
    providers: {
        lookupUserId: async (owner) => (owner?.subject === ALICE.subject ? 4101 : null),
        listProviders: async (actor) => (actor === 4101 ? [{ name: "azure-openai", usableByMe: true }, { name: "stampy", usableByMe: false }] : []),
        allCredentials: async () => [],
    },
    ...extra,
});
const options = (ref) => (ref ? { model: ref.slice(ref.indexOf(":") + 1), providerId: ref.slice(0, ref.indexOf(":")), provider: { type: "openai", baseUrl: "https://x.invalid" } } : null);
/** The provider edge: records each session it would open (opened) and, separately, each prompt sent (sends). */
function edge() {
    const opened = [];
    const sends = [];
    const createCopilotClient = (_options, provider) => ({
        start: async () => {},
        stop: async () => {},
        deleteSession: async () => {},
        createSession: async (sessionOpts) => {
            opened.push({ provider: provider ?? null, model: sessionOpts.model ?? null, sessionProvider: sessionOpts.provider ?? null });
            const handlers = {};
            return { id: "eph", on: (name, fn) => { handlers[name] = fn; }, send: async (message) => {
                sends.push({ model: sessionOpts.model ?? null, prompt: String(message?.prompt ?? "") });
                handlers["assistant.message"]?.({ data: { content: JSON.stringify({ mission: "m", tail: "t" }) } });
                handlers["session.idle"]?.();
            } };
        },
    });
    return { opened, sends, createCopilotClient };
}
const distillDeps = (cat, e, traces) => ({ catalog: cat, artifactStore: memoryStore(), resolveModelOptions: options, resolveSdkVersion: () => "v1",
    createCopilotClient: e.createCopilotClient, trace: (m) => traces.push(m) });

function withLlmDistiller(t) {
    const prev = process.env.PILOTSWARM_REGEN_LLM_DISTILLER;
    process.env.PILOTSWARM_REGEN_LLM_DISTILLER = "1";
    t.after(() => { if (prev === undefined) delete process.env.PILOTSWARM_REGEN_LLM_DISTILLER; else process.env.PILOTSWARM_REGEN_LLM_DISTILLER = prev; });
}

test("REGEN-ID-5 in-process distill: every identity sends to the same admitted model and provider (a refused candidate skipped, not swapped)", async (t) => {
    withLlmDistiller(t);
    const sent = {};
    for (const sessionId of Object.keys(ITEM17)) {
        const traces = [];
        const e = edge();
        const out = await runRegenDistill(distillDeps(eligibleCatalog(), e, traces),
            { sessionId, epoch: 0, requestedMode: "llm", attemptId: `a5-${sessionId}`, distillerModel: "stampy:distill-1", sessionModel: "azure-openai:chat-model" });
        sent[ITEM17[sessionId]] = { model: out.distillerModel, edge: e.opened.map((o) => `${o.provider?.baseUrl ?? "-"} ${o.model}`), sends: e.sends.map((m) => m.model) };
        assert.ok(traces.some((m) => m.includes("distiller model admitted: azure-openai:chat-model (provider azure-openai)")), `${sessionId}: ${traces.join(" | ")}`);
    }
    assert.deepEqual(sent.default, { model: "azure-openai:chat-model", edge: ["https://x.invalid chat-model"], sends: ["chat-model"] }, JSON.stringify(sent));
    assert.deepEqual(sent.user, sent.default);
    assert.deepEqual(sent.reader, sent.default);
});

test("REGEN-ID-6 in-process distill: no eligible provider, no owner, or a failed lookup sends nothing, for every identity", async (t) => {
    withLlmDistiller(t);
    const cases = [
        ["no eligible provider", eligibleCatalog(), { distillerModel: "stampy:distill-1", sessionModel: "stampy:chat-model" }],
        ["no owner", eligibleCatalog({ getSession: async (id) => (ownerRow(id) ? { ...ownerRow(id), owner: null } : null) }), { distillerModel: "azure-openai:chat-model" }],
        ["failed session lookup", eligibleCatalog({ getSession: async () => { throw new Error("cms down"); } }), { distillerModel: "azure-openai:chat-model" }],
        ["failed provider lookup", eligibleCatalog({ providers: { lookupUserId: async () => 4101, listProviders: async () => { throw new Error("provider store down"); }, allCredentials: async () => [] } }), { distillerModel: "azure-openai:chat-model" }],
    ];
    for (const [label, cat, models] of cases) {
        for (const sessionId of Object.keys(ITEM17)) {
            const traces = [];
            const e = edge();
            const out = await runRegenDistill(distillDeps(cat, e, traces), { sessionId, epoch: 0, requestedMode: "llm", attemptId: `a6-${sessionId}`, ...models });
            assert.equal(out.distillerModel, "(fallback:not-admitted)", `${label} ${sessionId}: ${traces.join(" | ")}`);
            assert.equal(e.opened.length, 0, `${label} ${sessionId}: no session opened`);
            assert.equal(e.sends.length, 0, `${label} ${sessionId}: nothing sent`);
            assert.doesNotMatch(JSON.stringify(out), /cms down|provider store down/, `${label}: no internal error in the package`);
        }
    }
});

test("REGEN-ID-7 spawned distiller: no admitted model spawns nothing, for every identity; an admitted one goes on with its provider", async () => {
    const { REGEN_DISTILLER_SERVICE_KIND, distillerSessionIdFor } = await import("../../dist/distiller-tools.js");
    for (const sessionId of Object.keys(ITEM17)) {
        const spawned = [];
        // An existing seeded distiller row for the admitted attempt: the activity reuses it (no new session, no send).
        const reusedId = typeof distillerSessionIdFor === "function" ? distillerSessionIdFor(sessionId, 0, "a7b") : "missing-export";
        const cat = eligibleCatalog({
            getSession: async (id) => (id === reusedId ? { sessionId: id, serviceKind: REGEN_DISTILLER_SERVICE_KIND, serviceOf: sessionId, model: "azure-openai:distill-1" } : ownerRow(id)),
            getSessionEventsBefore: async (id) => (id === reusedId ? [{ eventType: "user.message" }] : []),
            createSession: async () => { spawned.push(sessionId); throw new Error("createSession must not be reached"); },
        });
        const handlers = new Map();
        const manager = { resolveModelSessionOptions: (ref) => options(ref ?? "stampy:cluster-default") };
        // registerActivities(runtime, manager, sessionStore, githubToken, catalog, provider, storeUrl, ..., artifactStore (16th)).
        const args = [{ registerActivity: (name, fn) => handlers.set(name, fn) }, manager, null, undefined, cat, undefined, "postgres://unused"];
        args[15] = memoryStore();
        registerActivities(...args);
        const run = handlers.get("runRegenSpawnDistiller");
        const traces = [];
        const tctx = { traceInfo: (m) => traces.push(m), traceWarn() {} };
        const refused = await run(tctx, { sessionId, epoch: 0, requestedMode: "llm", attemptId: "a7", distillerModel: "stampy:distill-1" });
        assert.deepEqual(refused, { fallback: "not-admitted" }, `${sessionId}: ${traces.join(" | ")}`);
        const reached = await run(tctx, { sessionId, epoch: 0, requestedMode: "llm", attemptId: "a7b", distillerModel: "azure-openai:distill-1" });
        assert.equal(reached?.reused, true, `${sessionId}: ${JSON.stringify(reached)} ${traces.join(" | ")}`);
        assert.ok(traces.some((m) => m.includes("distiller model admitted: azure-openai:distill-1 (provider azure-openai)")), `${sessionId}: ${traces.join(" | ")}`);
        assert.deepEqual(spawned, [], `${sessionId}: no session was created`);
    }
});

// ── Item 17 (plan rev 4 §3a): the transcript disclosure policy, for both distiller paths and every identity ─────────
// The deployment's disclosure switches decide whether a transcript may leave for any model at all; they are read in the
// activity, before any eligibility read, seed or send:
//   PILOTSWARM_REGEN_DETERMINISTIC_ONLY=1  no transcript goes to any model, by either path;
//   PILOTSWARM_REGEN_LLM_DISTILLER (≠ "1") the in-process path sends nothing (opt-in).
// With disclosure off, an eligible provider (the owner may use it) receives zero sends, and nothing is tried elsewhere.
function withRegenEnv(t, values) {
    const keys = ["PILOTSWARM_REGEN_DETERMINISTIC_ONLY", "PILOTSWARM_REGEN_LLM_DISTILLER"];
    const before = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    for (const k of keys) { if (values[k] === undefined) delete process.env[k]; else process.env[k] = values[k]; }
    t.after(() => { for (const k of keys) { if (before[k] === undefined) delete process.env[k]; else process.env[k] = before[k]; } });
}
/** A catalog whose provider reads are counted: disclosure off must not even reach eligibility. */
function countingCatalog(extra = {}) {
    const reads = { listProviders: 0, lookupUserId: 0, createSession: 0 };
    const cat = eligibleCatalog({
        providers: {
            lookupUserId: async () => { reads.lookupUserId++; return 4101; },
            listProviders: async () => { reads.listProviders++; return [{ name: "azure-openai", usableByMe: true }]; },
            allCredentials: async () => [],
        },
        createSession: async () => { reads.createSession++; throw new Error("createSession must not be reached"); },
        ...extra,
    });
    return { cat, reads };
}

test("REGEN-ID-8 deterministic-only: neither path sends any transcript, for every identity, even to an eligible provider", async (t) => {
    withRegenEnv(t, { PILOTSWARM_REGEN_DETERMINISTIC_ONLY: "1", PILOTSWARM_REGEN_LLM_DISTILLER: "1" });
    for (const sessionId of Object.keys(ITEM17)) {
        // In-process path: the eligible candidate is not even resolved; zero sends, no eligibility read.
        const { cat, reads } = countingCatalog();
        const e = edge();
        const traces = [];
        const out = await runRegenDistill(distillDeps(cat, e, traces), { sessionId, epoch: 0, requestedMode: "llm", attemptId: `a8-${sessionId}`, distillerModel: "azure-openai:distill-1" });
        assert.equal(e.opened.length + e.sends.length, 0, `${sessionId}: in-process opened and sent nothing (${traces.join(" | ")})`);
        assert.equal(out.distillerModel, "(deterministic)", sessionId);
        assert.equal(reads.listProviders, 0, `${sessionId}: no eligibility read`);
        // Spawned path: no distiller session, no seed.
        const spawn = countingCatalog();
        const handlers = new Map();
        const args = [{ registerActivity: (name, fn) => handlers.set(name, fn) }, { resolveModelSessionOptions: (ref) => options(ref ?? "azure-openai:distill-1") },
            null, undefined, spawn.cat, undefined, "postgres://unused"];
        args[15] = memoryStore();
        registerActivities(...args);
        const result = await handlers.get("runRegenSpawnDistiller")({ traceInfo() {}, traceWarn() {} }, { sessionId, epoch: 0, requestedMode: "llm", attemptId: "a8", distillerModel: "azure-openai:distill-1" });
        assert.deepEqual(result, { fallback: "deterministic-only" }, sessionId);
        assert.deepEqual(spawn.reads, { listProviders: 0, lookupUserId: 0, createSession: 0 }, `${sessionId}: nothing read or created`);
    }
});

test("REGEN-ID-9 the in-process LLM distiller is opt-in: off, it sends nothing for every identity, even to an eligible provider", async (t) => {
    withRegenEnv(t, {});
    for (const sessionId of Object.keys(ITEM17)) {
        const { cat, reads } = countingCatalog();
        const e = edge();
        const out = await runRegenDistill(distillDeps(cat, e, []), { sessionId, epoch: 0, requestedMode: "llm", attemptId: `a9-${sessionId}`, distillerModel: "azure-openai:distill-1" });
        assert.equal(e.opened.length + e.sends.length, 0, sessionId);
        assert.equal(out.distillerModel, "(deterministic)", sessionId);
        assert.equal(reads.listProviders, 0, sessionId);
    }
});

// ── Item 17 (plan rev 5 §3b, rev 6 §3c): the request's own mode, in process, for every identity ───────────────────
// A regeneration requested with distill_mode "deterministic" reaches the in-process activity as requestedMode "deterministic".
// With the deployment-wide restriction off and the in-process LLM distiller on, it must still send nothing; the same
// request without it (an llm request, or its fallback after a failed spawn) sends once to the eligible provider.
test("REGEN-ID-10 a request for the deterministic package sends nothing in process, for every identity; the llm control sends once", async (t) => {
    withRegenEnv(t, { PILOTSWARM_REGEN_LLM_DISTILLER: "1" });
    for (const sessionId of Object.keys(ITEM17)) {
        const det = countingCatalog();
        const e = edge();
        const out = await runRegenDistill(distillDeps(det.cat, e, []),
            { sessionId, epoch: 0, attemptId: `a10-${sessionId}`, distillerModel: "azure-openai:distill-1", requestedMode: "deterministic" });
        assert.equal(out.distillerModel, "(deterministic)", sessionId);
        assert.equal(e.opened.length, 0, `${sessionId}: no session opened`);
        assert.equal(e.sends.length, 0, `${sessionId}: zero provider sends`);
        assert.equal(det.reads.listProviders, 0, `${sessionId}: no model admission was even read`);
        const ctl = countingCatalog();
        const control = edge();
        const sent = await runRegenDistill(distillDeps(ctl.cat, control, []),
            { sessionId, epoch: 0, requestedMode: "llm", attemptId: `a10c-${sessionId}`, distillerModel: "azure-openai:distill-1" });
        assert.equal(sent.distillerModel, "azure-openai:distill-1", sessionId);
        assert.deepEqual(control.opened.map((o) => `${o.provider?.baseUrl} ${o.model}`), ["https://x.invalid distill-1"], `${sessionId}: one session on the eligible provider`);
        assert.deepEqual(control.sends.map((m) => m.model), ["distill-1"], `${sessionId}: exactly one send`);
    }
});

// ── Item 17 (plan rev 6 §3c): an unmarked request is deterministic, for every identity ───────────────────────────────
// A frozen session handler (1.0.82–1.0.88), or a 1.0.89 execution recorded before the mode field, schedules the
// distill activities with no mode. Such input never reaches a model and never spawns a distiller, even with the
// in-process LLM distiller on, the deployment restriction off and an eligible provider. Only the current handler's
// explicit requestedMode "llm" may use a model.
test("REGEN-ID-11 an old (unmarked) request sends nothing and spawns nothing, for every identity; the current llm mark sends once", async (t) => {
    withRegenEnv(t, { PILOTSWARM_REGEN_LLM_DISTILLER: "1" });
    for (const sessionId of Object.keys(ITEM17)) {
        // In process, as a 1.0.82–1.0.88 handler schedules it (no mode field).
        const old = countingCatalog();
        const e = edge();
        const out = await runRegenDistill(distillDeps(old.cat, e, []),
            { sessionId, epoch: 0, attemptId: `a11-${sessionId}`, distillerModel: "azure-openai:distill-1", sessionModel: "azure-openai:chat-model" });
        assert.equal(out.distillerModel, "(deterministic)", sessionId);
        assert.equal(e.opened.length, 0, `${sessionId}: no session opened`);
        assert.equal(e.sends.length, 0, `${sessionId}: zero provider sends`);
        assert.equal(old.reads.listProviders, 0, `${sessionId}: no eligibility read`);
        // The spawn, as such a handler schedules it (no mode field): no distiller, nothing read or created.
        const spawn = countingCatalog();
        const handlers = new Map();
        const args = [{ registerActivity: (name, fn) => handlers.set(name, fn) }, { resolveModelSessionOptions: (ref) => options(ref ?? "azure-openai:distill-1") },
            null, undefined, spawn.cat, undefined, "postgres://unused"];
        args[15] = memoryStore();
        registerActivities(...args);
        const result = await handlers.get("runRegenSpawnDistiller")({ traceInfo() {}, traceWarn() {} }, { sessionId, epoch: 0, attemptId: "a11", distillerModel: "azure-openai:distill-1" });
        assert.deepEqual(result, { fallback: "unmarked" }, sessionId);
        assert.deepEqual(spawn.reads, { listProviders: 0, lookupUserId: 0, createSession: 0 }, `${sessionId}: nothing read or created`);
        // The current handler's authorized fallback carries the explicit llm mark: exactly one send on the eligible provider.
        const cur = countingCatalog();
        const c = edge();
        const sent = await runRegenDistill(distillDeps(cur.cat, c, []),
            { sessionId, epoch: 0, attemptId: `a11c-${sessionId}`, distillerModel: "azure-openai:distill-1", requestedMode: "llm" });
        assert.equal(sent.distillerModel, "azure-openai:distill-1", sessionId);
        assert.deepEqual(c.opened.map((o) => `${o.provider?.baseUrl} ${o.model}`), ["https://x.invalid distill-1"], `${sessionId}: one session on the eligible provider`);
        assert.deepEqual(c.sends.map((m) => m.model), ["distill-1"], `${sessionId}: exactly one send`);
    }
});
