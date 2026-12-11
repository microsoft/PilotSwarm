// A Run-as-me session regenerates with the deterministic closure package only: no LLM distiller session is spawned
// (it would hold the tree's "me" MCP servers), and the legacy in-activity LLM distill is not used either.
import test from "node:test";
import assert from "node:assert/strict";
import { registerActivities } from "../../dist/session-proxy.js";
import { runRegenDistill } from "../../dist/regen-worker.js";

const ALICE = { provider: "test", subject: "alice" };
const ROWS = {
    "ida-root": { root: "ida-root", mode: "user" },
    "ida-child": { root: "ida-root", mode: "user" },
    "m-alice": { root: "m-alice", mode: "managed" },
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

test("REGEN-ID-1 a Run-as-me session never spawns the LLM distiller session", async () => {
    let created = 0;
    const run = spawnActivity(catalog({ createSession: async () => { created++; } }));
    for (const sessionId of ["ida-root", "ida-child"]) {
        const out = await run(ctx, { sessionId, epoch: 0, attemptId: "a1" });
        assert.deepEqual(out, { fallback: "identity-session" }, sessionId);
    }
    assert.equal(created, 0);
});

test("REGEN-ID-2 a regular session still goes on to the distiller spawn", async () => {
    const run = spawnActivity(catalog());
    // No artifact store in this harness: reaching that check proves the identity gate let it through.
    await assert.rejects(run(ctx, { sessionId: "m-alice", epoch: 0, attemptId: "a1" }), /artifact store/);
});

test("REGEN-ID-3 an unreadable identity refuses the spawn (fail closed)", async () => {
    const run = spawnActivity(catalog({ getSessionIdentity: async () => { throw new Error("cms down"); } }));
    await assert.rejects(run(ctx, { sessionId: "ida-root", epoch: 0, attemptId: "a1" }), /cms down/);
});

test("REGEN-ID-3a a legacy catalog without identity support is managed; supported unknown rows and modes refuse", async () => {
    const legacy = catalog({ getSessionIdentity: undefined });
    const runLegacy = spawnActivity(legacy);
    await assert.rejects(runLegacy(ctx, { sessionId: "missing", epoch: 0, attemptId: "a1" }), /artifact store/);
    const schemaOff = catalog({
        identitySchemaAvailable: () => false,
        getSessionIdentity: async () => { throw new Error("must not be called without identity schema"); },
    });
    const runSchemaOff = spawnActivity(schemaOff);
    await assert.rejects(runSchemaOff(ctx, { sessionId: "missing", epoch: 0, attemptId: "a1" }), /artifact store/);
    for (const cat of [
        catalog({ getSessionIdentity: async () => null }),
        catalog({ getSessionIdentity: async () => ({ mode: "unknown", rootSessionId: "missing" }) }),
    ]) {
        const run = spawnActivity(cat);
        await assert.rejects(run(ctx, { sessionId: "missing", epoch: 0, attemptId: "a1" }), /identity lookup unavailable|unknown session|unknown identity mode/i);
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

test("REGEN-ID-4 the in-activity distill stays deterministic for a Run-as-me session even with the LLM distiller on", async (t) => {
    const prev = process.env.PILOTSWARM_REGEN_LLM_DISTILLER;
    process.env.PILOTSWARM_REGEN_LLM_DISTILLER = "1";
    t.after(() => { if (prev === undefined) delete process.env.PILOTSWARM_REGEN_LLM_DISTILLER; else process.env.PILOTSWARM_REGEN_LLM_DISTILLER = prev; });
    let modelLookups = 0;
    const deps = { catalog: catalog(), artifactStore: memoryStore(), resolveModelOptions: () => { modelLookups++; return null; }, trace() {} };
    const out = await runRegenDistill(deps, { sessionId: "ida-child", epoch: 0, attemptId: "a1" });
    assert.equal(out.distillerModel, "(deterministic)");
    assert.equal(modelLookups, 0, "no model is resolved for a Run-as-me session");
    await runRegenDistill(deps, { sessionId: "m-alice", epoch: 0, attemptId: "a2" });
    assert.ok(modelLookups > 0, "a regular session still tries the LLM distiller");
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
    await assert.rejects(runRegenDistill(deps, { sessionId: "missing", epoch: 0, attemptId: "a1" }), /unknown session/i);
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
    await runRegenDistill(deps, { sessionId: "legacy-managed", epoch: 0, attemptId: "a1" });
    assert.equal(modelLookups, 1);
});
