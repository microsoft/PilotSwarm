/**
 * Run-as-me batch: Workflows refused clearly, display-only canvases in the tree.
 *
 * Workflows: no Workflow can run as the user yet, so every Workflow tool refuses
 * with IDENTITY_TOOL_NOT_SUPPORTED and a next step, and runs nothing.
 *
 * Canvas: draw_canvas, update_canvas, read_canvas and show_canvas work on the
 * session's own canvas or an ancestor's in the same tree, display only. Any
 * other target or artifact source, an interactive contract, a manifest that
 * asks for workspace or KV access, and an identity lookup that fails are
 * refused before any read or write. canvas_kv, publish_canvas_app and
 * find_canvas_app refuse with IDENTITY_TOOL_NOT_SUPPORTED.
 *
 * Run: node --test test/unit/identity-runasme-batch.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as identitySessions from "../../dist/identity-sessions.js";
import { SessionManager } from "../../dist/session-manager.js";
import { createCanvasOperations, canvasTickKeyCount } from "../../dist/canvas-operations.js";

const DENIED = "IDENTITY_SESSION_DENIED";
const NOT_SUPPORTED = "IDENTITY_TOOL_NOT_SUPPORTED";
const FLAG = "PILOTSWARM_IDENTITY_SESSIONS";
const ALICE = { provider: "test", subject: "alice" };
const ROWS = {
    "ida-root": { root: "ida-root", mode: "user", owner: ALICE },
    "ida-child": { root: "ida-root", mode: "user", owner: ALICE },
    "idb-root": { root: "idb-root", mode: "user", owner: ALICE },
    "m-alice": { root: "m-alice", mode: "managed", owner: ALICE },
};
const identityOf = (id) => {
    const r = ROWS[id];
    if (!r) return null;
    return { mode: r.mode, provider: r.mode === "user" ? r.owner.provider : null, subject: r.mode === "user" ? r.owner.subject : null, rootSessionId: r.root };
};
const rowOf = (id) => (ROWS[id] ? { sessionId: id, owner: ROWS[id].owner, rootSessionId: ROWS[id].root, state: "running", status: "running", isSystem: false } : null);
const catalog = (overrides = {}) => ({
    cmsSchema: "cms_batch",
    getSessionIdentity: async (id) => identityOf(id),
    getSessionIdentities: async (ids) => new Map(ids.filter((id) => ROWS[id]).map((id) => [id, identityOf(id)])),
    getSession: async (id) => rowOf(id),
    ...overrides,
});
const brokenCatalog = () => catalog({
    getSessionIdentity: async () => { throw new Error("lookup down"); },
    getSessionIdentities: async () => { throw new Error("lookup down"); },
});
const lineage = async (id) => (ROWS[id] ? Object.keys(ROWS).filter((sid) => ROWS[sid].root === ROWS[id].root) : []);

/** A store that records every call with its arguments. */
function recordingStore(extra = {}, rows = []) {
    const calls = [];
    const base = { capabilities: { search: true, embedder: true }, ...extra };
    const store = new Proxy(base, {
        get(target, prop) {
            if (prop in target) return target[prop];
            if (typeof prop !== "string" || prop === "then") return undefined;
            return async (...args) => {
                calls.push({ method: prop, args });
                if (prop === "readFacts" || prop === "readUncrawledFacts") return { count: rows.length, facts: rows };
                if (prop === "storeFact") return Array.isArray(args[0]) ? { stored: args[0].length, facts: [] } : { key: args[0]?.key, shared: false };
                return { deleted: true, count: rows.length, facts: rows, mode: "lexical" };
            };
        },
    });
    return { store, calls };
}
const methods = (calls) => calls.map((call) => call.method);
const text = (value) => JSON.stringify(value ?? null);

function withFlag(t, value) {
    const before = process.env[FLAG];
    if (value === undefined) delete process.env[FLAG];
    else process.env[FLAG] = value;
    t.after(() => {
        if (before === undefined) delete process.env[FLAG];
        else process.env[FLAG] = before;
    });
}

// ── Workflows ────────────────────────────────────────────────

test("RB-W1 every Workflow tool refuses with IDENTITY_TOOL_NOT_SUPPORTED, gives a next step, and runs nothing", async () => {
    const names = identitySessions.IDENTITY_WORKFLOW_TOOLS;
    for (const name of ["enable_workflows", "spawn_workflow", "send_workflow_input", "read_workflow", "update_workflow"]) {
        assert.ok(names.includes(name), `${name} is a Workflow tool`);
    }
    const ran = [];
    const guarded = identitySessions.guardIdentitySessionToolHandlers(
        names.map((name) => ({ name, handler: async () => { ran.push(name); return "ran"; } })));
    for (const tool of guarded) {
        const result = await tool.handler({ name: "x" }, { sessionId: "ida-root" });
        assert.equal(result?.resultType, "failure", `${tool.name}: ${text(result)}`);
        assert.equal(result.code, NOT_SUPPORTED, `${tool.name} carries ${NOT_SUPPORTED}`);
        assert.match(String(result.textResultForLlm), /Nothing was started/, tool.name);
        assert.match(String(result.textResultForLlm), /Next: use a regular session/, tool.name);
    }
    assert.deepEqual(ran, [], "no Workflow handler ran");
});

function managerFixture(t, storeExtra) {
    const home = fs.mkdtempSync(join(tmpdir(), "ps-identity-batch-"));
    const configs = [];
    const manager = new SessionManager(undefined, null, {}, home);
    const facts = recordingStore(storeExtra);
    manager.setFactStore(facts.store);
    const open = (config) => {
        configs.push(config);
        fs.mkdirSync(join(home, config.sessionId), { recursive: true });
        return { disconnect: async () => {}, rpc: { tasks: { list: async () => ({ tasks: [] }), cancel: async () => ({ cancelled: true }) } } };
    };
    manager.ensureClient = async () => ({
        createSession: async (config) => open(config),
        resumeSession: async (_id, config) => open(config),
        deleteSession: async () => {},
    });
    manager.setSessionCatalog(catalog());
    t.after(async () => {
        for (const id of [...manager.sessions.keys()]) await manager.dropWarmSession(id);
        fs.rmSync(home, { recursive: true, force: true });
    });
    return { manager, configs, facts };
}
const toolOf = (config, name) => (config.tools ?? []).find((tool) => tool.name === name);

// ── Canvas ───────────────────────────────────────────────────

const BOB = { provider: "test", subject: "bob" };
/** Canvas world: a parent chain per session. The odd chains (ida-x*) model a broken lineage, to prove the tree check stands alone. */
const CANVAS_ROWS = {
    "ida-root": { root: "ida-root", mode: "user", owner: ALICE, parent: null },
    "ida-child": { root: "ida-root", mode: "user", owner: ALICE, parent: "ida-root" },
    "ida-grand": { root: "ida-root", mode: "user", owner: ALICE, parent: "ida-child" },
    "idb-root": { root: "idb-root", mode: "user", owner: ALICE, parent: null },
    "bob-root": { root: "bob-root", mode: "user", owner: BOB, parent: null },
    "m-alice": { root: "m-alice", mode: "managed", owner: ALICE, parent: null },
    "ida-x-root": { root: "ida-root", mode: "user", owner: ALICE, parent: "idb-root" },
    "ida-x-bob": { root: "ida-root", mode: "user", owner: ALICE, parent: "bob-root" },
    "ida-x-managed": { root: "ida-root", mode: "user", owner: ALICE, parent: "m-alice" },
    "m-under-ida": { root: "m-under-ida", mode: "managed", owner: ALICE, parent: "ida-root" },
    "m-noid": { root: "m-noid", mode: "managed", owner: ALICE, parent: null },
    "m-under-noid": { root: "m-noid", mode: "managed", owner: ALICE, parent: "m-noid" },
    "m-orphan": { root: "m-orphan", mode: "managed", owner: ALICE, parent: "gone-parent" },
};
const canvasIdentity = (id) => {
    const r = CANVAS_ROWS[id];
    if (!r) return null;
    return { mode: r.mode, provider: r.mode === "user" ? r.owner.provider : null, subject: r.mode === "user" ? r.owner.subject : null, rootSessionId: r.root };
};
const PAGE = "<!doctype html><p>status</p>";
const manifestPage = (manifest) => `<!doctype html>\n<!-- CANVAS-APP-MANIFEST\n${JSON.stringify({ name: "app", description: "d", ...manifest })}\n-->\n<html><p>x</p></html>`;

/** In-memory catalog and artifact store; every read of bytes and every write is recorded. */
function canvasWorld({ brokenIdentity = false, noIdentity = [], noLookup = false, identityOverride = {} } = {}) {
    const calls = [];
    const events = [];
    const revs = new Map();
    const files = new Map();
    const at = (sid, slot) => `${sid}:${slot}`;
    const catalog = {
        async getSession(id) { return CANVAS_ROWS[id] ? { sessionId: id, parentSessionId: CANVAS_ROWS[id].parent, sessionKind: "agent" } : null; },
        async getSessionIdentity(id) {
            if (brokenIdentity) throw new Error("lookup down");
            if (Object.hasOwn(identityOverride, id)) return identityOverride[id];
            return noIdentity.includes(id) ? null : canvasIdentity(id);
        },
        async getSessionEventsBefore(sid, _before, limit, types) {
            return events.filter((e) => e.sessionId === sid && types.includes(e.eventType)).slice(-limit).reverse().map((e) => ({ data: e.data }));
        },
        async recordEvents(sid, evs) {
            calls.push(["recordEvents", sid]);
            for (const e of evs) events.push({ sessionId: sid, eventType: e.eventType, data: e.data });
        },
        async getSessionCanvases(sid) {
            return [...revs].filter(([k]) => k.startsWith(`${sid}:`)).map(([k, latestRev]) => ({ slot: Number(k.slice(k.lastIndexOf(":") + 1)), latestRev }));
        },
        async mintCanvasRev(sid, slot, seed) {
            calls.push(["mintCanvasRev", sid]);
            const next = Math.max(revs.get(at(sid, slot)) ?? 0, seed) + 1;
            revs.set(at(sid, slot), next);
            return next;
        },
        async upsertSessionCanvas(sid, slot, _name, rev) { calls.push(["upsertSessionCanvas", sid]); revs.set(at(sid, slot), rev); },
        async setCanvasKvManifest(sid) { calls.push(["setCanvasKvManifest", sid]); },
        async canvasLiveAvailable() { return false; },
        async canvasKvWrite() { calls.push(["canvasKvWrite"]); return {}; },
        async canvasKvRead() { calls.push(["canvasKvRead"]); return { entries: [] }; },
    };
    const artifactStore = {
        async uploadArtifact(sid, filename, text) {
            calls.push(["uploadArtifact", sid]);
            files.set(`${sid}/${filename}`, text);
        },
        async downloadArtifact(sid, filename) {
            calls.push(["downloadArtifact", sid]);
            if (!files.has(`${sid}/${filename}`)) throw new Error(`no artifact ${filename}`);
            return { isBinary: false, body: Buffer.from(files.get(`${sid}/${filename}`)) };
        },
        async downloadArtifactText(sid, filename) {
            calls.push(["downloadArtifactText", sid]);
            if (!files.has(`${sid}/${filename}`)) throw new Error(`no artifact ${filename}`);
            return files.get(`${sid}/${filename}`);
        },
    };
    if (noLookup) delete catalog.getSessionIdentity;
    return {
        calls,
        events,
        put: (sid, filename, text) => files.set(`${sid}/${filename}`, text),
        ops: (writer, mode = "agent") => createCanvasOperations({
            catalog, artifactStore, factStore: null, writerSessionId: writer, workerNodeId: "unit", agentIdentity: null, mode,
        }),
    };
}

test("RB-C1 an identity session draws, updates, reads and shows its own canvas and an ancestor's in its tree", async () => {
    const world = canvasWorld();
    // One slot per case: live ticks on one target and slot are rate-limited to one per 100 ms.
    for (const [slot, writer, target] of [[1, "ida-root", undefined], [2, "ida-child", "parent"], [3, "ida-grand", "ida-root"]]) {
        const ops = world.ops(writer);
        const drawn = await ops.drawCanvas({ html: PAGE, session_id: target, slot });
        assert.ok(Number.isInteger(drawn.rev), `${writer} → ${target ?? "self"} draw: ${text(drawn)}`);
        const updated = await ops.updateCanvas({ data: { n: 1 }, session_id: target, slot });
        assert.equal(updated.error, undefined, `update: ${text(updated)}`);
        const read = await ops.readCanvas({ session_id: target, slot });
        assert.equal(read.error, undefined, `read: ${text(read)}`);
        assert.match(text(read), /status/, "read returns the drawn page");
        const shown = await ops.showCanvas({ session_id: target, slot });
        assert.equal(shown.presented, true, `show: ${text(shown)}`);
    }
    // Same-session artifact: an omitted source and the caller's own id both work.
    world.put("ida-child", "page.html", PAGE);
    const fromOwn = await world.ops("ida-child").drawCanvas({ fromArtifact: { filename: "page.html" } });
    assert.ok(Number.isInteger(fromOwn.rev), text(fromOwn));
    const fromOwnNamed = await world.ops("ida-child").drawCanvas({ fromArtifact: { sessionId: "ida-child", filename: "page.html" } });
    assert.ok(Number.isInteger(fromOwnNamed.rev), text(fromOwnNamed));
});

test("RB-C2 a target outside the tree or owner is refused with FORBIDDEN before any read or write", async () => {
    const cases = [
        ["ida-child", "idb-root"], ["ida-child", "bob-root"], ["ida-child", "m-alice"], ["ida-root", "ida-child"],
        ["ida-x-root", "parent"], ["ida-x-bob", "parent"], ["ida-x-managed", "parent"], ["m-under-ida", "parent"],
    ];
    for (const [writer, target] of cases) {
        const world = canvasWorld();
        const ops = world.ops(writer);
        const results = [
            await ops.drawCanvas({ html: PAGE, session_id: target, slot: 10 }),
            await ops.updateCanvas({ data: { n: 1 }, session_id: target, slot: 10 }),
            await ops.readCanvas({ session_id: target, slot: 10 }),
            await ops.showCanvas({ session_id: target, slot: 10 }),
        ];
        for (const result of results) {
            assert.ok(result?.error, `${writer} → ${target}: ${text(result)}`);
            assert.doesNotMatch(String(result.error), /rate|too fast|interval/i, "refused by the tree rule, not the tick limit");
            assert.doesNotMatch(String(result.error), /status/, "no content in the refusal");
        }
        if (writer.startsWith("ida-x") || writer === "m-under-ida") {
            for (const result of results) assert.equal(result.code, "FORBIDDEN", `${writer} → ${target}: ${text(result)}`);
        }
        assert.deepEqual(world.calls, [], `${writer} → ${target}: nothing was read or written`);
        assert.deepEqual(world.events, []);
    }
});

test("RB-C3 another session's artifact, an interactive contract and a manifest asking for actions, workspace or KV are refused with no side effect", async () => {
    const refusedDraws = [
        { fromArtifact: { sessionId: "ida-root", filename: "page.html" } },
        { fromArtifact: { sessionId: "idb-root", filename: "page.html" } },
        { fromArtifact: { sessionId: "m-alice", filename: "page.html" } },
        { html: PAGE, responseContract: { actions: { go: { x: "string" } } } },
    ];
    for (const args of refusedDraws) {
        const world = canvasWorld();
        for (const sid of ["ida-root", "idb-root", "m-alice"]) world.put(sid, "page.html", PAGE);
        const result = await world.ops("ida-child").drawCanvas(args);
        assert.equal(result?.code, "FORBIDDEN", `${text(args)}: ${text(result)}`);
        assert.match(String(result.error), /Nothing was drawn/);
        assert.deepEqual(world.calls, [], `${text(args)}: nothing was read or written`);
    }
    for (const manifest of [
        { responseContract: { actions: { go: { x: "string" } } } },
        { workspace: { folders: ["work"] } },
        { kv: { write: "viewers" } },
    ]) {
        for (const source of ["inline", "artifact"]) {
            const world = canvasWorld();
            world.put("ida-child", "app.html", manifestPage(manifest));
            const args = source === "inline" ? { html: manifestPage(manifest) } : { fromArtifact: { filename: "app.html" } };
            const result = await world.ops("ida-child").drawCanvas(args);
            assert.equal(result?.code, "FORBIDDEN", `${source} ${text(manifest)}: ${text(result)}`);
            const writes = world.calls.filter(([name]) => name !== "downloadArtifact");
            assert.deepEqual(writes, [], `${source} ${text(manifest)}: no revision, upload or event`);
        }
    }
    const plain = canvasWorld();
    const card = await plain.ops("ida-child").drawCanvas({ html: manifestPage({}) });
    assert.ok(Number.isInteger(card.rev), `a display-only manifest still draws: ${text(card)}`);
});

test("RB-C4 canvas_kv and publish refuse with IDENTITY_TOOL_NOT_SUPPORTED; a failed identity lookup refuses every canvas call", async () => {
    const world = canvasWorld();
    const ops = world.ops("ida-root");
    for (const result of [await ops.canvasKv({ op: "list" }), await ops.publishCanvasApp({ name: "x", description: "d" })]) {
        assert.equal(result?.code, NOT_SUPPORTED, text(result));
    }
    assert.deepEqual(world.calls, []);
    const broken = canvasWorld({ brokenIdentity: true });
    const bops = broken.ops("ida-root");
    for (const result of [
        await bops.drawCanvas({ html: PAGE }), await bops.updateCanvas({ data: {} }), await bops.readCanvas({}),
        await bops.showCanvas({}), await bops.canvasKv({ op: "list" }),
    ]) {
        assert.ok(result?.error, text(result));
        assert.equal(result.code, "FORBIDDEN", text(result));
    }
    assert.deepEqual(broken.calls, [], "a failed lookup reads and writes nothing");
});

test("RB-C5 a managed session's canvas is unchanged, and it still cannot pull an identity session's artifact", async () => {
    const world = canvasWorld();
    world.put("ida-root", "page.html", PAGE);
    const ops = world.ops("m-alice");
    const drawn = await ops.drawCanvas({ html: manifestPage({ responseContract: { actions: { go: { x: "string" } } } }) });
    assert.ok(Number.isInteger(drawn.rev), text(drawn));
    assert.ok(drawn.responseContract, "a managed session keeps interactive canvases");
    const pulled = await ops.drawCanvas({ fromArtifact: { sessionId: "ida-root", filename: "page.html" } });
    assert.ok(pulled?.error, text(pulled));
    assert.equal(world.calls.filter(([name, sid]) => name === "downloadArtifact" && sid === "ida-root").length, 0);
});

test("RB-C8 a refused tick on another tree's canvas takes no tick budget or queue place on the target", async () => {
    for (const mode of ["agent", "script"]) {
        const world = canvasWorld();
        const slot = mode === "agent" ? 7 : 8;
        for (const owner of ["ida-root", "bob-root"]) {
            const drawn = await world.ops(owner).drawCanvas({ html: PAGE, slot });
            assert.ok(Number.isInteger(drawn.rev), text(drawn));
        }
        const keysBefore = canvasTickKeyCount();
        for (const writer of ["m-under-ida", "ida-x-bob"]) {
            const refused = await world.ops(writer, mode).updateCanvas({ data: { n: 1 }, session_id: "parent", slot });
            assert.equal(refused?.code, "FORBIDDEN", `${mode} ${writer}: ${text(refused)}`);
        }
        assert.equal(canvasTickKeyCount(), keysBefore, `${mode}: a refusal stamps no tick key`);
        for (const owner of ["ida-root", "bob-root"]) {
            const own = await world.ops(owner).updateCanvas({ data: { n: 2 }, slot });
            assert.equal(own.error, undefined, `${mode} ${owner}: the owner's next tick is not held back by a refused one: ${text(own)}`);
        }
    }
});

test("RB-C9 publish runs the tree rule on the resolved target before reading anything", async () => {
    const world = canvasWorld();
    const result = await world.ops("m-under-ida").publishCanvasApp({ name: "x", description: "d", session_id: "parent" });
    assert.equal(result?.code, "FORBIDDEN", text(result));
    assert.match(String(result.error), /publish_canvas_app refused/);
    assert.deepEqual(world.calls, [], "nothing was read or written");
});

test("RB-C10 with identity lookup on, a missing writer or target identity and an ancestor with no catalog row refuse before any read or write", async () => {
    const refusedEverywhere = async (world, writer, sessionId, what) => {
        const ops = world.ops(writer);
        const results = [
            await ops.drawCanvas({ html: PAGE, session_id: sessionId }),
            await ops.updateCanvas({ data: { n: 1 }, session_id: sessionId }),
            await ops.readCanvas({ session_id: sessionId }),
            await ops.showCanvas({ session_id: sessionId }),
            await ops.publishCanvasApp({ name: "x", description: "d", session_id: sessionId }),
        ];
        for (const result of results) {
            assert.ok(result?.error, `${what}: ${text(result)}`);
            assert.equal(result.rev, undefined, `${what}: nothing was drawn`);
        }
        assert.deepEqual(world.calls, [], `${what}: nothing was read or written`);
    };
    // The writer's own identity is missing: its own canvas is refused too (no self short-circuit).
    await refusedEverywhere(canvasWorld({ noIdentity: ["m-alice"] }), "m-alice", undefined, "missing writer identity");
    // A managed writer and an ancestor whose identity is missing.
    await refusedEverywhere(canvasWorld({ noIdentity: ["m-noid"] }), "m-under-noid", "parent", "missing target identity");
    await refusedEverywhere(canvasWorld({ noIdentity: ["m-noid"] }), "m-under-noid", "m-noid", "missing target identity by id");
    // The ancestor link points at a session the catalog no longer has.
    await refusedEverywhere(canvasWorld(), "m-orphan", "gone-parent", "ancestor with no catalog row");
    // Control: a managed tree with identities still works; a catalog with no identity support is unchanged.
    const ok = canvasWorld();
    assert.ok(Number.isInteger((await ok.ops("m-under-noid").drawCanvas({ html: PAGE, session_id: "parent" })).rev));
    const legacy = canvasWorld({ noLookup: true });
    assert.ok(Number.isInteger((await legacy.ops("m-orphan").drawCanvas({ html: PAGE, session_id: "gone-parent" })).rev),
        "without identity support the old lineage rule applies");
});

test("RB-C11 a malformed or unknown identity for the writer or the target refuses, like Workflows; only managed and well-formed user pass", async () => {
    const refusedEverywhere = async (world, writer, sessionId, what) => {
        const ops = world.ops(writer);
        const results = [
            await ops.drawCanvas({ html: PAGE, session_id: sessionId }),
            await ops.updateCanvas({ data: { n: 1 }, session_id: sessionId }),
            await ops.readCanvas({ session_id: sessionId }),
            await ops.showCanvas({ session_id: sessionId }),
            await ops.publishCanvasApp({ name: "x", description: "d", session_id: sessionId }),
        ];
        for (const result of results) {
            assert.ok(result?.error, `${what}: ${text(result)}`);
            assert.equal(result.rev, undefined, `${what}: nothing was drawn`);
        }
        assert.deepEqual(world.calls, [], `${what}: nothing was read or written`);
    };
    const bad = {
        "unknown mode": { mode: "service", rootSessionId: "m-noid" },
        "no mode": { rootSessionId: "m-noid" },
        "a string": "managed",
        "a user without a subject": { mode: "user", provider: "test", subject: "", rootSessionId: "m-noid" },
    };
    for (const [what, value] of Object.entries(bad)) {
        await refusedEverywhere(canvasWorld({ identityOverride: { "m-noid": value } }), "m-noid", undefined, `writer: ${what}`);
        await refusedEverywhere(canvasWorld({ identityOverride: { "m-noid": value } }), "m-under-noid", "parent", `target: ${what}`);
    }
    const ok = canvasWorld();
    assert.ok(Number.isInteger((await ok.ops("m-under-noid").drawCanvas({ html: PAGE, session_id: "parent" })).rev), "managed still works");
});

test("RB-C6 the guard passes the four tree canvas tools only when tree canvas is on; kv, publish and find never run", async () => {
    const names = ["draw_canvas", "update_canvas", "read_canvas", "show_canvas", "canvas_kv", "publish_canvas_app", "find_canvas_app"];
    assert.deepEqual([...identitySessions.IDENTITY_CANVAS_TREE_TOOLS].sort(), names.slice(0, 4).sort());
    for (const name of identitySessions.IDENTITY_CANVAS_TREE_TOOLS) {
        assert.ok(!identitySessions.IDENTITY_SESSION_TOOL_ALLOWLIST.includes(name), `${name} is not on the static allowlist`);
    }
    const make = () => names.map((name) => ({ name, handler: async () => "ran" }));
    for (const tool of identitySessions.guardIdentitySessionToolHandlers(make(), { treeCanvasEnabled: true })) {
        const result = await tool.handler({}, { sessionId: "ida-root" });
        if (identitySessions.IDENTITY_CANVAS_TREE_TOOLS.includes(tool.name)) assert.equal(result, "ran", tool.name);
        else {
            assert.equal(result?.code, NOT_SUPPORTED, `${tool.name}: ${text(result)}`);
            assert.match(String(result.textResultForLlm), /Next:/, tool.name);
        }
    }
    for (const tool of identitySessions.guardIdentitySessionToolHandlers(make())) {
        const result = await tool.handler({}, { sessionId: "ida-root" });
        assert.notEqual(result, "ran", `${tool.name} does not run without tree canvas`);
    }
});

test("RB-C7 an identity root and child are offered the four canvas tools, can call them, and the prompt says so", async (t) => {
    withFlag(t, "1");
    const { manager, configs } = managerFixture(t, { supportsIdentityScoping: true });
    for (const id of ["ida-root", "ida-child"]) {
        await manager.getOrCreate(id, { toolNames: [] }, { turnIndex: 0 });
        const config = configs.at(-1);
        for (const name of identitySessions.IDENTITY_CANVAS_TREE_TOOLS) {
            assert.ok(config.availableTools.includes(name), `${id}: ${name} is offered`);
            const decision = await config.onPermissionRequest({ kind: "custom-tool", toolName: name }, { sessionId: id });
            assert.match(String(decision?.kind), /^approve/, `${id}: ${name} can be called`);
        }
        for (const name of ["canvas_kv", "publish_canvas_app", "find_canvas_app"]) {
            assert.ok(!config.availableTools.includes(name), `${id}: ${name} is not offered`);
        }
        const prompt = JSON.stringify(config.systemMessage ?? null);
        assert.match(prompt, /## Canvas in this session/);
        assert.doesNotMatch(prompt, /Canvas, Workflows/);
    }
});
