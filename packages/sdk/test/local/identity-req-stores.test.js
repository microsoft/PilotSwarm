/**
 * Requirement row 14, "Existing sharing semantics remain stable": the facts, artifact and canvas stores answer every
 * principal as they did before identity sessions (PilotSwarm main 888bc1ca, the merge-base of PR 457).
 *
 * One matrix, run in two modes by this same file:
 *   - CAPTURE (PS_ROW14_CAPTURE=<path>, at 888bc1ca): runs the matrix and writes every outcome to <path>, with the
 *     capturing commit (PS_ROW14_COMMIT). The result is committed as test/fixtures/identity-req-stores/pre-feature.json.
 *   - ASSERT (default): runs the matrix and compares it with the frozen fixture, twice:
 *       1. a store without an identity registry (the default deployment);
 *       2. a deployment that registers default and an owner-bound private identity, with an identity session of the
 *          same owner and its facts, artifacts and canvas in the same stores. Default sessions answer as before.
 *     A head result is compared on the fields the pre-feature result had (fields added since are not compared); every
 *     recorded value, outcome, error status and code, byte digest and notification must be equal.
 *
 * Portal plane (PortalRuntime.call and its bespoke artifact and share-link doors, ownership enforced, cluster admin
 * scope): alice (owner), bob (write grant on alice's private root), carol (read grant), dave (stranger; viewer of
 * alice's shared_read and shared_write roots), admin, a canvas share-link holder and a wrong token.
 * Agent plane (worker-trusted tools as a session runs them: createFactTools with the spawn-tree lookup,
 * createArtifactTools, createCanvasOperations): the writer is alice's child session; targets are itself, "parent",
 * its root, its child, its sibling, dave's root and a system session.
 * Notifications: the session events and live topics each write adds to its target.
 *
 * Real catalog, fact store, artifact store (filesystem) and portal runtime on a disposable PostgreSQL. Synthetic values.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { join } from "node:path";
import { createTestEnv } from "../helpers/local-env.js";
import { PortalRuntime } from "../../../app/web/runtime.js";
import { createFactTools } from "../../dist/facts-tools.js";
import { createArtifactTools } from "../../dist/artifact-tools.js";
import { createCanvasOperations } from "../../dist/canvas-operations.js";
import { resolveSpawnTreeSessionIds } from "../../dist/worker.js";
import { workflowBaseInstructionsArtifact } from "../../dist/workflow/base-instructions.js";
import { rootBinding } from "../helpers/identity-root.mjs";

const FIXTURE = new URL("../fixtures/identity-req-stores/pre-feature.json", import.meta.url);
const CAPTURE = process.env.PS_ROW14_CAPTURE || null;
const TIMEOUT = 300_000;

const persona = (id) => ({ provider: "dev", subject: id, email: `${id}@dev.local`, displayName: id[0].toUpperCase() + id.slice(1) });
const ALICE = persona("alice"), BOB = persona("bob"), CAROL = persona("carol"), DAVE = persona("dave"), ADMIN = persona("admin");
const USERS = [["alice", ALICE, "user"], ["bob", BOB, "user"], ["carol", CAROL, "user"], ["dave", DAVE, "user"], ["admin", ADMIN, "admin"]];
const auth = (principal, role) => ({ principal, authorization: { role, allowed: true } });
const OWNER_ONLY = workflowBaseInstructionsArtifact("0123456789abcdef".repeat(4));
const APP = "<!doctype html><html><body><h1>row 14 app</h1></body></html>";
const sha = (value) => createHash("sha256").update(value).digest("hex");

// The trees. a-root is alice's private root (bob writes, carol reads); a-child, a-grand and a-sib are in its tree.
const SESSIONS = [
    ["a-root", { owner: ALICE }],
    ["a-child", { owner: ALICE, parentSessionId: "a-root" }],
    ["a-grand", { owner: ALICE, parentSessionId: "a-child" }],
    ["a-sib", { owner: ALICE, parentSessionId: "a-root" }],
    ["a-sread", { owner: ALICE, visibility: "shared_read" }],
    ["a-swrite", { owner: ALICE, visibility: "shared_write" }],
    ["d-root", { owner: DAVE }],
    ["sys", { isSystem: true }],
];
const PORTAL_TARGETS = ["a-root", "a-child", "a-sread", "a-swrite", "d-root", "sys", "missing"];
const AGENT_TARGETS = ["a-child", "parent", "a-root", "a-grand", "a-sib", "d-root", "sys"];

// ── Normalization: the same at capture and assert ───────────────────
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const VOLATILE_KEY = /^(seq|afterSeq|lastSeq|nextSeq|durationMs|elapsedMs)$/;
const SECRET_KEY = /token|link|url/i;
function norm(value, key = "") {
    if (value === undefined) return "<undefined>";
    if (value === null) return null;
    if (Buffer.isBuffer(value) || value instanceof Uint8Array) return { bytes: value.length, sha256: sha(Buffer.from(value)) };
    if (value instanceof Date) return "<ts>";
    if (Array.isArray(value)) return value.map((v) => norm(v, key));
    if (typeof value === "object") {
        const out = {};
        for (const k of Object.keys(value).sort()) out[k] = norm(value[k], k);
        return out;
    }
    if (typeof value === "string") {
        if (ISO.test(value)) return "<ts>";
        // A tool's JSON text result is compared as the object it holds, so a field added later is not a change.
        if (/^[[{]/.test(value)) {
            try { return { json: norm(JSON.parse(value), key) }; } catch { /* plain text */ }
        }
        if (SECRET_KEY.test(key) && /[A-Za-z0-9_-]{20,}/.test(value)) return "<secret>";
        if (value.length > 300) return { chars: value.length, sha256: sha(value) };
        return value;
    }
    if (typeof value === "number" && (VOLATILE_KEY.test(key) || value > 1e12)) return "<n>";
    return value;
}
const sortBy = (rows, f) => [...rows].sort((a, b) => (f(a) < f(b) ? -1 : f(a) > f(b) ? 1 : 0));
const factRows = (result) => ({
    count: result?.count,
    facts: sortBy((result?.facts ?? []).map((f) => norm({ key: f.key, value: f.value, shared: f.shared, sessionId: f.sessionId ?? null })),
        (f) => `${f.key}|${f.sessionId}`),
});
const artifactRows = (listed) => {
    const rows = Array.isArray(listed) ? listed : listed?.artifacts ?? [];
    return sortBy(rows.map((e) => (typeof e === "string" ? { filename: e } : norm({ filename: e.filename, sizeBytes: e.sizeBytes }))), (e) => e.filename);
};
async function outcome(fn, shape = norm) {
    try {
        return { ok: true, value: shape(await fn()) };
    } catch (error) {
        // Every own field of the error is kept, so a field the head adds to a refusal is seen.
        const fields = error && typeof error === "object"
            ? Object.fromEntries(Object.getOwnPropertyNames(error).filter((k) => !["message", "stack", "status", "code"].includes(k)).map((k) => [k, error[k]]))
            : {};
        return { ok: false, status: error?.status ?? null, code: error?.code ?? null, message: String(error?.message ?? error), fields: norm(fields) };
    }
}

/** Builds the stores, seeds them and runs every operation of the matrix; returns the outcome record. */
async function runMatrix({ withIdentity = null } = {}) {
    const env = createTestEnv("row14_stores");
    await env.ready();
    const saved = {};
    const setEnv = (key, value) => { saved[key] = process.env[key]; if (value == null) delete process.env[key]; else process.env[key] = value; };
    for (const [key, value] of Object.entries({
        PILOTSWARM_CMS_SCHEMA: env.cmsSchema, PILOTSWARM_DUROXIDE_SCHEMA: env.duroxideSchema,
        PILOTSWARM_FACTS_SCHEMA: env.factsSchema, HORIZON_FACTS_SCHEMA: env.factsSchema,
        ARTIFACT_DIR: join(env.baseDir, "artifacts"), AZURE_STORAGE_CONNECTION_STRING: null, AZURE_STORAGE_ACCOUNT_URL: null,
        PORTAL_AUTH_PROVIDER: "dev", PORTAL_AUTH_DEV_ALLOW: "true", PORTAL_AUTH_DEV_USERS: "admin:admin,alice:user,bob:user,carol:user,dave:user",
        AUTHZ_ADMIN_SCOPE: "cluster", AUTHZ_ENFORCE_OWNERSHIP: "true", SESSIONS_SYSTEM_VISIBILITY: "admin",
        PORTAL_AUTH_ALLOW_UNAUTHENTICATED: "false",
    })) setEnv(key, value);
    for (const key of Object.keys(process.env).filter((k) => k.startsWith("PORTAL_AUTH_ENTRA_"))) setEnv(key, null);
    const runtime = new PortalRuntime({ store: env.store, mode: "remote" });
    runtime.authz = { adminScope: "cluster", enforce: true, defaultVisibility: "private", systemVisibility: "admin" };
    try {
        await runtime.transport.mgmt.start();
        runtime.started = true;
        const mgmt = runtime.transport.mgmt;
        const catalog = mgmt._catalog;
        const factStore = mgmt._factStore;
        const artifactStore = runtime.transport.artifactStore;
        const rec = {};
        const put = (path, value) => { rec[path] = value; };

        // ── Seed: as the sessions' own agents and the owner would ──
        for (const [id, opts] of SESSIONS) await catalog.createSession(id, { model: "test:model", ...opts,
            ...(opts.parentSessionId ? {} : rootBinding()) });
        await catalog.grantSessionShare("a-root", BOB, "write", ALICE);
        await catalog.grantSessionShare("a-root", CAROL, "read", ALICE);
        if (withIdentity) await withIdentity.seed({ catalog, mgmt, artifactStore, factStore });
        await mgmt.storeFact({ key: "row14/shared/seed", value: { v: "shared" }, shared: true });
        for (const [id] of SESSIONS) {
            await mgmt.storeFact({ key: `row14/${id}/seed`, value: { v: id }, shared: false, sessionId: id });
            await mgmt.storeFact({ key: `row14/${id}/seed-del`, value: { v: id }, shared: false, sessionId: id });
            await artifactStore.uploadArtifact(id, "note.txt", `note of ${id}\n`, "text/plain");
        }
        await artifactStore.uploadArtifact("a-root", OWNER_ONLY, "owner-only role text", "text/markdown");
        await artifactStore.uploadArtifact("a-root", "app.html", APP, "text/html");
        for (const id of ["a-root", "a-sread", "a-swrite", "d-root"]) {
            const ops = createCanvasOperations({ catalog, artifactStore, factStore, writerSessionId: id, workerNodeId: "row14", mode: "agent" });
            put(`seed/${id}/drawCanvas`, await outcome(() => ops.drawCanvas({ html: `<p>canvas of ${id}</p>`, slot: 1, note: "seed" })));
            put(`seed/${id}/updateCanvas`, await outcome(() => ops.updateCanvas({ data: { n: 1, of: id }, slot: 1 })));
            put(`seed/${id}/canvasKv.put`, await outcome(() => ops.canvasKv({ op: "put", key: "app/state", value: { n: 1, of: id }, slot: 1 })));
        }

        // Notifications: what a write adds to its target's events and live topics.
        const snapshot = async (id) => {
            if (id === "missing" || id === "parent") return null;
            const events = await catalog.getSessionEvents(id, 0, 5000);
            const live = await catalog.getLive(id);
            return { seq: events.reduce((m, e) => Math.max(m, Number(e.seq) || 0), 0), live: new Map(live.map((r) => [r.topic, Number(r.seq)])) };
        };
        const added = async (id, before) => {
            if (!before) return null;
            const events = (await catalog.getSessionEvents(id, before.seq, 5000)).filter((e) => Number(e.seq) > before.seq);
            const live = (await catalog.getLive(id)).filter((r) => Number(r.seq) > (before.live.get(r.topic) ?? -1));
            return norm({
                events: events.map((e) => ({ eventType: e.eventType, data: e.data })),
                live: sortBy(live.map((r) => ({ topic: r.topic, payload: r.payload })), (r) => r.topic),
            });
        };
        const write = async (path, target, fn, shape) => {
            const before = await snapshot(target);
            put(path, { ...(await outcome(fn, shape)), notifications: await added(target, before) });
        };

        const call = (who, role, method, params) => runtime.call(method, params, auth(who, role));

        // ── Portal plane: reads ──
        const portalReads = async (phase) => {
            for (const [name, who, role] of USERS) {
                put(`portal/${phase}/${name}/readFacts.all`, await outcome(() => call(who, role, "readFacts", { keyPattern: "row14/%" }), factRows));
                for (const target of PORTAL_TARGETS) {
                    const p = `portal/${phase}/${name}/${target}`;
                    put(`${p}/readFacts`, await outcome(() => call(who, role, "readFacts", { keyPattern: "row14/%", sessionId: target }), factRows));
                    put(`${p}/listArtifacts`, await outcome(() => call(who, role, "listArtifacts", { sessionId: target }), artifactRows));
                    put(`${p}/downloadArtifact`, await outcome(() => call(who, role, "downloadArtifact", { sessionId: target, filename: "note.txt" })));
                    put(`${p}/readArtifactBase64`, await outcome(() => call(who, role, "readArtifactBase64", { sessionId: target, filename: "note.txt" })));
                    put(`${p}/getArtifactMetadata`, await outcome(() => call(who, role, "getArtifactMetadata", { sessionId: target, filename: "note.txt" }),
                        (m) => norm(m && { filename: m.filename, sizeBytes: m.sizeBytes })));
                    put(`${p}/downloadArtifactBinary`, await outcome(() => runtime.downloadArtifactBinary(target, "note.txt", auth(who, role)),
                        (a) => norm({ filename: a?.filename, sizeBytes: a?.sizeBytes, body: a?.body })));
                    put(`${p}/ownerOnly.download`, await outcome(() => call(who, role, "downloadArtifact", { sessionId: target, filename: OWNER_ONLY })));
                    put(`${p}/getCanvasLive`, await outcome(() => call(who, role, "getCanvasLive", { sessionId: target }),
                        (rows) => sortBy((rows ?? []).map((r) => norm(r)), (r) => JSON.stringify(r))));
                    put(`${p}/readCanvasKv.get`, await outcome(() => call(who, role, "readCanvasKv", { sessionId: target, slot: 1, key: "app/state" })));
                    put(`${p}/readCanvasKv.list`, await outcome(() => call(who, role, "readCanvasKv", { sessionId: target, slot: 1, prefix: "" })));
                    put(`${p}/canvas.html`, await outcome(() => runtime.downloadArtifactBinary(target, "canvas.html", auth(who, role)),
                        (a) => norm({ body: a?.body })));
                }
            }
        };
        await portalReads("r1");

        // ── Portal plane: writes ──
        for (const [name, who, role] of USERS) {
            put(`portal/w/${name}/storeFact.shared`, await outcome(() => call(who, role, "storeFact",
                { input: { key: `row14/shared/by-${name}`, value: { by: name }, shared: true } })));
            for (const target of PORTAL_TARGETS) {
                const p = `portal/w/${name}/${target}`;
                await write(`${p}/storeFact`, target, () => call(who, role, "storeFact",
                    { input: { key: `row14/${target}/by-${name}`, value: { by: name }, sessionId: target } }));
                await write(`${p}/uploadArtifact`, target, () => call(who, role, "uploadArtifact",
                    { sessionId: target, filename: `by-${name}.txt`, content: `written by ${name}\n`, contentType: "text/plain" }));
                await write(`${p}/writeCanvasKv`, target, () => call(who, role, "writeCanvasKv",
                    { sessionId: target, slot: 1, ops: [{ op: "put", key: `user/${name}`, value: { by: name } }] }));
                await write(`${p}/deleteFact`, target, () => call(who, role, "deleteFact",
                    { input: { key: `row14/${target}/seed-del`, sessionId: target } }));
            }
        }
        // Canvas KV write policy: readers may write once the owner opens the canvas to them.
        await write("portal/kvAccess/alice/readers", "a-root", () => call(ALICE, "user", "setCanvasKvAccess", { sessionId: "a-root", slot: 1, access: "readers" }));
        await write("portal/kvAccess/bob/owner", "a-root", () => call(BOB, "user", "setCanvasKvAccess", { sessionId: "a-root", slot: 1, access: "owner" }));
        await write("portal/kvAccess/dave/readers", "a-sread", () => call(DAVE, "user", "setCanvasKvAccess", { sessionId: "a-sread", slot: 1, access: "readers" }));
        for (const [name, who, role] of USERS) {
            await write(`portal/kvReaders/${name}/a-root/writeCanvasKv`, "a-root", () => call(who, role, "writeCanvasKv",
                { sessionId: "a-root", slot: 1, ops: [{ op: "put", key: `readers/${name}`, value: { by: name } }] }));
        }

        // ── Share link: who can mint it, and what the token doors give ──
        let token = null;
        for (const [name, who, role] of USERS) {
            await write(`portal/link/${name}/resetCanvasShareLink`, "a-sread", async () => {
                const minted = await call(who, role, "resetCanvasShareLink", { sessionId: "a-sread", slot: 1 });
                if (name === "alice") token = minted?.token ?? null;
                return minted;
            });
        }
        const tokenNow = token;
        const doors = async (phase, raw) => {
            put(`link/${phase}/doc`, await outcome(() => runtime.getCanvasShareDoc(raw), (d) => norm(d && { slot: d.slot, sessionId: d.sessionId, html: d.html })));
            put(`link/${phase}/kv`, await outcome(() => runtime.getCanvasShareKv(raw, {})));
            put(`link/${phase}/live`, await outcome(() => runtime.getCanvasShareLive(raw)));
        };
        put("link/minted", { token: typeof tokenNow === "string" && tokenNow.length > 0 });
        await doors("holder", tokenNow);
        await doors("wrong", "not-a-token-row14");
        await write("portal/link/alice/removeCanvasShareLink", "a-sread", () => call(ALICE, "user", "removeCanvasShareLink", { sessionId: "a-sread", slot: 1 }));
        await doors("removed", tokenNow);

        // ── Agent plane: alice's child session ──
        const factTools = Object.fromEntries(createFactTools({
            factStore, artifactStore, catalog,
            getLineageSessionIds: (sessionId) => resolveSpawnTreeSessionIds(sessionId, catalog),
        }).map((t) => [t.name, t]));
        const artifactTools = Object.fromEntries(createArtifactTools({ blobStore: artifactStore, catalog }).map((t) => [t.name, t]));
        const canvas = createCanvasOperations({ catalog, artifactStore, factStore, writerSessionId: "a-child", workerNodeId: "row14", mode: "agent" });
        // As the worker invokes a tool: the durable session id (and the Copilot session id, the same here).
        const inv = { sessionId: "a-child", durableSessionId: "a-child", agentId: "row14" };
        const tool = (t, args) => t.handler(args, inv);
        for (const scope of ["accessible", "session", "shared", "descendants"]) {
            put(`agent/read_facts.${scope}`, await outcome(() => tool(factTools.read_facts, { key_pattern: "row14/%", scope, limit: 500 }), factRows));
        }
        await write("agent/store_fact.session", "a-child", () => tool(factTools.store_fact, { key: "row14/agent/k", value: { by: "a-child" } }));
        await write("agent/store_fact.shared", "a-child", () => tool(factTools.store_fact, { key: "row14/agent/shared", value: { by: "a-child" }, shared: true }));
        for (const target of AGENT_TARGETS) {
            const p = `agent/${target}`;
            const real = target === "parent" ? "a-root" : target;
            put(`${p}/read_facts`, await outcome(() => tool(factTools.read_facts, { key_pattern: "row14/%", session_id: real, limit: 500 }), factRows));
            put(`${p}/list_artifacts`, await outcome(() => tool(artifactTools.list_artifacts, { sessionId: real })));
            put(`${p}/read_artifact`, await outcome(() => tool(artifactTools.read_artifact, { sessionId: real, filename: "note.txt" })));
            put(`${p}/read_artifact.ownerOnly`, await outcome(() => tool(artifactTools.read_artifact, { sessionId: real, filename: OWNER_ONLY })));
            await write(`${p}/write_artifact.fromArtifact`, "a-child", () => tool(artifactTools.write_artifact,
                { filename: `copy-of-${real}.txt`, fromArtifact: { sessionId: real, filename: "note.txt" } }));
            put(`${p}/readCanvas`, await outcome(() => canvas.readCanvas({ slot: 1, session_id: target, includeData: true })));
            put(`${p}/canvasKv.get`, await outcome(() => canvas.canvasKv({ op: "get", key: "app/state", slot: 1, session_id: target })));
            put(`${p}/canvasKv.list`, await outcome(() => canvas.canvasKv({ op: "list", prefix: "", slot: 1, session_id: target })));
            await write(`${p}/drawCanvas`, real, () => canvas.drawCanvas({ html: `<p>drawn by a-child on ${target}</p>`, slot: 2, session_id: target }));
            // update_canvas refuses ticks on one slot under 100 ms apart ("parent" and a-root are one slot): a pause
            // keeps the outcome independent of the machine's speed.
            await new Promise((resolve) => setTimeout(resolve, 150));
            await write(`${p}/updateCanvas`, real, () => canvas.updateCanvas({ patch: { by: "a-child" }, slot: 2, session_id: target }));
            await write(`${p}/canvasKv.put`, real, () => canvas.canvasKv({ op: "put", key: "agent/a-child", value: { on: target }, slot: 1, session_id: target }));
        }

        // ── After the writes: what each user sees of them ──
        await portalReads("r2");
        return rec;
    } finally {
        try { await runtime.transport.mgmt.stop(); } finally {
            await env.cleanup();
            for (const [key, value] of Object.entries(saved)) { if (value == null) delete process.env[key]; else process.env[key] = value; }
        }
    }
}

/** The head result on the fields the pre-feature result had (additions are not compared). */
function onBaseFields(actual, expected) {
    if (Array.isArray(expected)) {
        if (!Array.isArray(actual) || actual.length !== expected.length) return actual;
        return expected.map((e, i) => onBaseFields(actual[i], e));
    }
    if (expected && typeof expected === "object") {
        if (!actual || typeof actual !== "object" || Array.isArray(actual)) return actual;
        return Object.fromEntries(Object.keys(expected).map((k) => [k, k in actual ? onBaseFields(actual[k], expected[k]) : "<missing>"]));
    }
    return actual;
}

// ── Head-only fields: listed for review; refused results and other principals' data must not gain any ──
const IDENTITY_TOKENS = ["row14-me", "i-root", "i-child", "Row 14 owner"];
const PRINCIPAL_TOKENS = Object.fromEntries(USERS.map(([name, p]) => [name, [`"${p.subject}"`, `dev/${p.subject}`, p.email, `"${p.displayName}"`]]));
const valueClass = (v) => (v === null ? "null" : Array.isArray(v) ? `array(${v.length})` : typeof v === "object" ? `object{${Object.keys(v).join(",")}}` : typeof v);
/** Each field of `actual` that `expected` does not have, with whether it sits in a refusal (ok false, an error, a refused key). */
function headOnlyFields(actual, expected, path = "", denied = false, out = []) {
    const deniedHere = denied || (expected && typeof expected === "object" && !Array.isArray(expected)
        && (expected.ok === false || typeof expected.error === "string" || (expected.error && typeof expected.error === "object")));
    if (Array.isArray(expected)) {
        if (Array.isArray(actual)) expected.forEach((e, i) => headOnlyFields(actual[i], e, `${path}[${i}]`, deniedHere, out));
        return out;
    }
    if (expected && typeof expected === "object" && actual && typeof actual === "object" && !Array.isArray(actual)) {
        for (const key of Object.keys(actual)) {
            if (key in expected) headOnlyFields(actual[key], expected[key], `${path}.${key}`, deniedHere, out);
            else out.push({ path: `${path}.${key}`, value: actual[key], denied: deniedHere });
        }
    }
    return out;
}
/** Why a head-only field is not allowed, or null: in a refusal, identity data, or a principal the base cell never named. */
function headOnlyProblem(cell, field, expectedCell) {
    if (field.denied) return "a head-only field on a refused result";
    const text = JSON.stringify({ [field.path]: field.value });
    if (IDENTITY_TOKENS.some((t) => text.includes(t))) return "identity session or identity data";
    if (/identity/i.test(field.path) && ![null, "default", "<undefined>"].includes(field.value)) return "a non-default identity value";
    const base = JSON.stringify(expectedCell);
    const caller = cell.split("/")[2];
    for (const [name, tokens] of Object.entries(PRINCIPAL_TOKENS)) {
        if (name === caller) continue;
        if (tokens.some((t) => text.includes(t)) && !tokens.some((t) => base.includes(t))) return `names ${name}, whom the base result did not name`;
    }
    return null;
}

/** Registers default plus an owner-bound (owner token broker) private identity and seeds an identity session of alice's (head only). */
async function identityDeployment() {
    const registry = await import("../../dist/identity-registry.js");
    registry.resetIdentityRegistryForTests();
    registry.registerIdentity({ id: "default", label: "Default", provider: registry.ambientProvider(), default: true, policy: { sharing: "allowed" } });
    registry.registerIdentity({ id: "row14-me", label: "Row 14 owner", provider: registry.ownerTokenBrokerProvider(), policy: { ownerBound: true, sharing: "private" } });
    registry.declareNoInteractionPolicy();
    registry.sealIdentityRegistry({ env: {} });
    return {
        reset: () => registry.resetIdentityRegistryForTests(),
        async seed({ catalog, mgmt, artifactStore }) {
            // Admitted as a create boundary admits an owner-bound root (a person's own request).
            await catalog.createSession("i-root", { model: "test:model", owner: ALICE, identityMode: "user", ...rootBinding("row14-me"),
                identityAdmission: registry.admitIdentityRoot("i-root", "row14-me") });
            await catalog.createSession("i-child", { model: "test:model", owner: ALICE, parentSessionId: "i-root" });
            await mgmt.storeFact({ key: "row14/i-root/seed", value: { v: "identity" }, shared: false, sessionId: "i-root" });
            await mgmt.storeFact({ key: "row14/i-child/seed", value: { v: "identity" }, shared: false, sessionId: "i-child" });
            await artifactStore.uploadArtifact("i-root", "note.txt", "identity note\n", "text/plain");
            await artifactStore.uploadArtifact("i-root", "canvas.html", "<p>identity canvas</p>", "text/html");
        },
    };
}

describe("row 14: existing sharing semantics remain stable (facts, artifacts, canvas)", () => {
    if (CAPTURE) {
        it("captures the pre-feature outcomes", { timeout: TIMEOUT }, async () => {
            const outcomes = await runMatrix();
            fs.writeFileSync(CAPTURE, JSON.stringify({
                capturedAt: new Date().toISOString(),
                commit: process.env.PS_ROW14_COMMIT || null,
                // The bytes of this file that captured it (recorded, not checked: later edits keep the fixture).
                testFileSha256: sha(fs.readFileSync(new URL(import.meta.url))),
                node: process.version,
                cells: Object.keys(outcomes).length,
                outcomes,
            }, null, 2) + "\n");
            expect(Object.keys(outcomes).length).toBeGreaterThan(0);
        });
        return;
    }

    let fixture;
    beforeAll(() => { fixture = JSON.parse(fs.readFileSync(FIXTURE, "utf8")); });

    const report = {};
    afterAll(() => {
        if (process.env.PS_ROW14_EXTRAS) fs.writeFileSync(process.env.PS_ROW14_EXTRAS, JSON.stringify(report, null, 2) + "\n");
    });
    const compare = (actual, label) => {
        const expected = fixture.outcomes;
        expect(Object.keys(actual).sort(), `${label}: the same cells`).toEqual(Object.keys(expected).sort());
        const changed = [];
        const added = [];
        for (const cell of Object.keys(expected)) {
            const seen = onBaseFields(actual[cell], expected[cell]);
            if (JSON.stringify(seen) !== JSON.stringify(expected[cell])) changed.push({ cell, expected: expected[cell], actual: seen });
            for (const field of headOnlyFields(actual[cell], expected[cell])) {
                added.push({ cell, path: field.path, valueClass: valueClass(field.value), example: field.value, denied: field.denied,
                    problem: headOnlyProblem(cell, field, expected[cell]) });
            }
        }
        report[label] = added;
        expect(changed, `${label}: cells whose outcome changed`).toEqual([]);
        expect(added.filter((f) => f.problem), `${label}: head-only fields that are not allowed`).toEqual([]);
    };

    it("the fixture was captured at the pre-feature merge-base and covers every plane", () => {
        expect(fixture.commit).toBe("888bc1ca666df325944412d66552071ed4e53e82");
        const cells = Object.keys(fixture.outcomes);
        for (const prefix of ["portal/r1/", "portal/w/", "portal/kvReaders/", "portal/link/", "link/holder/", "agent/", "portal/r2/"]) {
            expect(cells.some((c) => c.startsWith(prefix)), prefix).toBe(true);
        }
        // The matrix holds both decisions: allowed and refused cells.
        const values = Object.values(fixture.outcomes);
        expect(values.some((o) => o.ok === true)).toBe(true);
        expect(values.some((o) => o.ok === false)).toBe(true);
    });

    it("a store without identities answers every principal exactly as before", { timeout: TIMEOUT }, async () => {
        compare(await runMatrix(), "no identity registry");
    });

    it("with registered identities and an identity session in the same stores, default sessions answer exactly as before", { timeout: TIMEOUT }, async () => {
        const deployment = await identityDeployment();
        try {
            compare(await runMatrix({ withIdentity: deployment }), "identity session present");
        } finally {
            deployment.reset();
        }
    });
});
