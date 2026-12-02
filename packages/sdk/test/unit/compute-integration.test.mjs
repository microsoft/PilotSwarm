/**
 * Focused integration unit tests for PR 1 compute wiring across PilotSwarmClient, SessionManager, and PilotSwarmWorker:
 *   - createSession validates & persists computeTarget in creationConfig, rejects computeTarget + workspace and a catalog that drops the
 *     target (deleting the row that create wrote, so no later send runs it), and the catalog refuses a target it cannot store and any change of placement once a row exists, even a row a create
 *     without a target inserted while it ran;
 *   - resumeSession and the send's merge refuse changing or adding computeTarget (a stored config resume cannot read leaves it to the
 *     send, which refuses to start what it cannot read), and every path refuses a target with a worker
 *     workspace, default folders or working directory (createSessionForAgent included); computeTarget null names none, as absent does, also in a
 *     config stored on the worker (its reset, image check, delegation and workspace check are local); the web client refuses a non-null
 *     computeTarget on create, create for an agent and resume rather than drop it;
 *   - SessionManager binds/releases remote runtimes with ABA token protection, strips worker MCP/skills/workingDirectory/additionalDirectories,
 *     scopes remote model grants per session, clears bindings on shutdown(), and never tells a compute provider about a destroy;
 *   - a release forgets only its own turn's warm session and waits for a hung disconnect no longer than its deadline, as a later open, a destroy,
 *     an invalidation and a drop do; an open whose binding ends (a shutdown, a release) while it opens publishes no warm session; a model grant ends
 *     with its binding and with an open that fails after it; a native create or resume that does not answer within its deadline fails for a
 *     retry, frees the session and never publishes what it opens later; a binding opened for one compute target is refused to a session on another;
 *   - a model grant holds the model the worker resolved for the turn and its provider's API version, and a session that names no model gets none;
 *   - a compute provider is told about a deleted session only, with the target its stored creation config names, also for a delete the fast
 *     paths make (delete_agent, manage_agent_session, a retired session's delete command);
 *   - spawn-tool capture and the external workspace check refuse a session on a compute target before any local work, and the workspace
 *     check on a worker with compute targets or providers refuses a session whose placement cannot be read;
 *   - a remote session's task pids never select or signal a process of this worker (teardown cancel and shutdown), and a shutdown never waits
 *     for a remote session's shell list;
 *   - runTurn refuses a session whose compute target this worker does not have enabled for good, and for a retry on a worker with no targets;
 *   - the remote tool policy: a remote session is declared no workspace, load_agent or Workflow tool, no argument that names a worker path
 *     (fromFile, toFile), which its handlers refuse too, and its prompt says files go to artifacts inline; a local session's are unchanged;
 *   - a session on a compute target starts and changes no Workflow (its tools, a person's start through the management client and the shared
 *     start refuse it) and delegates no tools, and its image turn starts no local client: its
 *     images go only to a model whose catalog entry declares vision;
 *   - a remote conversation is created at turn 0 and at an epoch start, after the delete of the one the remote held answers (one that does not
 *     answer in time fails the turn for a retry and sends no create), and only resumed later (a remote that lost it refuses the turn for a retry), a remote open that fails is a retryable REMOTE_RUNTIME_UNAVAILABLE, and
 *     neither runTurn's lossy replay, its connection-closed retry of a lost transport and its failure for missing state nor a state reset
 *     touches anything local for a session on a compute target;
 *   - a store-owned turn passes the runTurn gate before its runtime is bound, binds it for its own target and commits the sandbox's archive; a session
 *     whose id the store cannot carry is refused for good before the store is read or a sandbox opened; a
 *     turn that ends without a commit drops the sandbox cache and settles for good only on a refusal that repeating cannot fix; it resumes
 *     whenever the store holds a head (on a warm sandbox, or a cold one that hydrates it) and creates only without one; the handler it gives
 *     its provider serves its own binding only, and a binding it did not make is refused before any sandbox opens; a lease's client
 *     serves one session at a time; a native resume past the remote open deadline (the provider open's default too) fails for a retry; and
 *     a cancelled attempt (#382) returns cancelled, commits nothing and drops the sandbox cache, so its retry runs the turn from the stored head;
 *   - a child spawned by a session on a compute target is created on that target, through spawnChildSession and through the turn's spawn_agent:
 *     a custom child in every lineage, with the parent's ceiling and no capture of its tools, and a named agent only in an ownerless lineage (an
 *     owned lineage's is refused up front); spawn_agent is declared to it without grant, tools or workspace, which its handler refuses;
 *   - PilotSwarmWorker fails closed at start() on a missing provider or a store-owned target it cannot serve (no openStoreOwned, bad storeOwned
 *     settings, a session store without opaque archives) and refuses late registerComputeProvider();
 *     a start that fails after validation can be retried, and concurrent starts share one outcome; a start whose runtime fails to start
 *     keeps its compute providers and can be retried; a worker whose compute providers stop() disposed does not start again.
 *
 * Run: node --test test/unit/compute-integration.test.mjs   (requires a prior build)
 */

import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
    ComputeTargetError,
    FilesystemSessionStore,
    ManagedSession,
    PilotSwarmClient,
    PilotSwarmWorker,
    RemoteRuntimeError,
    STORE_OWNED_DEFAULT_DEADLINES_MS,
    SessionManager,
    WebPilotSwarmClient,
    isRemoteRuntimeError,
} from "../../dist/index.js";
import { ComputeRegistry } from "../../dist/compute-target.js";
import { parseStoreOwnedTarget, runStoreOwnedRemoteTurn } from "../../dist/remote-store-owned.js";
import { registerActivities } from "../../dist/session-proxy.js";
import { createArtifactTools } from "../../dist/artifact-tools.js";
import { REMOTE_FILES_NOTE, REMOTE_NAMED_AGENT_REFUSAL, REMOTE_SPAWN_FORM, REMOTE_TOOL_POLICY, REMOTE_WORKFLOW_REFUSAL, REMOTE_WORKFLOW_TOOLS,
    remoteSessionTools } from "../../dist/remote-tool-policy.js";
import { withRemoteFilesNote } from "../../dist/session-manager.js";
import { PgSessionCatalog, createChangesComputePlacement } from "../../dist/cms.js";
import { ModelProviderRegistry } from "../../dist/model-providers.js";
import { PilotSwarmManagementClient } from "../../dist/management-client.js";
import { startSessionWorkflowDefinition } from "../../dist/workflow/session-definitions.js";
import { WorkflowStoreError } from "../../dist/workflow/store-primitives.js";

function sampleTarget(overrides = {}) {
    return {
        id: "target-remote-1",
        kind: "provider-alpha",
        statePolicy: "store-owned",
        displayName: "Remote Pool",
        enabled: true,
        config: { region: "east" },
        ...overrides,
    };
}

function fakeCatalog() {
    const rows = new Map();
    const creationConfigs = new Map();
    return {
        rows,
        creationConfigs,
        async createSession(sessionId, opts = {}) {
            // The real catalog's rule (tested on PgSessionCatalog below).
            const existing = rows.has(sessionId) ? { creationConfig: creationConfigs.get(sessionId) ?? null } : null;
            if (createChangesComputePlacement(existing, opts.creationConfig)) {
                throw new ComputeTargetError(`session ${sessionId} cannot change or add a compute target after it is created`);
            }
            rows.set(sessionId, { sessionId, state: "pending", model: opts.model ?? null, sessionKind: "agent" });
            if (opts.creationConfig) creationConfigs.set(sessionId, opts.creationConfig);
        },
        async getSession(sessionId) {
            return rows.get(sessionId) ?? null;
        },
        async getSessionCreationConfig(sessionId) {
            return creationConfigs.get(sessionId) ?? null;
        },
        // As the real catalog: a deleted row is no longer read; its creation config stays.
        async softDeleteSession(sessionId) {
            rows.delete(sessionId);
        },
        async recordEvents() {},
        async updateSession() {},
    };
}

test("PilotSwarmClient.createSession persists computeTarget and resumeSession enforces immutability", async () => {
    const catalog = fakeCatalog();
    const client = new PilotSwarmClient({ store: "sqlite::memory:" });
    client._catalog = catalog;
    client.duroxideClient = {
        async getInstanceInfo() { return { status: "Unknown" }; },
        async getStatus() { return {}; },
    };

    const session = await client.createSession({
        computeTarget: { targetId: "target-remote-1" },
    });
    assert.deepEqual(catalog.creationConfigs.get(session.sessionId)?.computeTarget, { targetId: "target-remote-1" });

    // Local workspace + computeTarget is refused before any CMS write.
    await assert.rejects(
        () => client.createSession({
            sessionId: "sess-conflict-ws",
            computeTarget: { targetId: "target-remote-1" },
            workspace: { root: "git", folder: "repo" },
        }),
        ComputeTargetError,
    );
    assert.equal(catalog.rows.has("sess-conflict-ws"), false);

    // Repeating the same computeTarget on resume succeeds; changing it is refused.
    await client.resumeSession(session.sessionId, { computeTarget: { targetId: "target-remote-1" } });
    await assert.rejects(
        () => client.resumeSession(session.sessionId, { computeTarget: { targetId: "target-other" } }),
        ComputeTargetError,
    );

    // Adding a computeTarget onto an existing local session is refused.
    const localSession = await client.createSession({});
    assert.equal(catalog.creationConfigs.get(localSession.sessionId)?.computeTarget, undefined);
    await assert.rejects(
        () => client.resumeSession(localSession.sessionId, { computeTarget: { targetId: "target-remote-1" } }),
        ComputeTargetError,
    );
    // A duplicate create cannot add a target to the existing row either.
    await assert.rejects(
        () => client.createSession({ sessionId: localSession.sessionId, computeTarget: { targetId: "target-remote-1" } }),
        ComputeTargetError,
    );
    assert.equal(catalog.creationConfigs.get(localSession.sessionId)?.computeTarget, undefined);

    // A catalog that cannot store a creation config refuses a target before any write.
    const { getSessionCreationConfig: _omitted, ...withoutCreationConfig } = fakeCatalog();
    client._catalog = withoutCreationConfig;
    await assert.rejects(
        () => client.createSession({ sessionId: "sess-no-config-store", computeTarget: { targetId: "target-remote-1" } }),
        ComputeTargetError,
    );
    assert.equal(withoutCreationConfig.rows.has("sess-no-config-store"), false);
});

test("PilotSwarmClient.createSession: a catalog that does not store the compute target is refused, its new row is deleted, and no local config is kept", async () => {
    const catalog = fakeCatalog();
    const store = catalog.createSession;
    // A custom catalog that drops a field it does not know.
    catalog.createSession = async (sessionId, opts = {}) => {
        const { computeTarget: _dropped, ...kept } = opts.creationConfig ?? {};
        return store(sessionId, { ...opts, creationConfig: kept });
    };
    const starts = [];
    const duroxideClient = {
        async getInstanceInfo() { return { status: "Unknown" }; },
        async getStatus() { return {}; },
        async startOrchestrationVersioned(id) { starts.push(id); },
        async enqueueEvent() {},
    };
    const client = new PilotSwarmClient({ store: "sqlite::memory:" });
    client._catalog = catalog;
    client.duroxideClient = duroxideClient;
    const refusal = (id) => (err) => err instanceof ComputeTargetError
        && err.message === `COMPUTE_TARGET_INVALID: the session catalog did not store the compute target of session ${id}; the session is not started`;
    await assert.rejects(
        () => client.createSession({ sessionId: "s-dropped", computeTarget: { targetId: "target-remote-1" } }),
        refusal("s-dropped"),
    );
    assert.equal(client.sessionConfigs.has("s-dropped"), false);
    assert.equal(catalog.rows.has("s-dropped"), false, "the refused create's row is deleted");
    // Another client's resume and send of that id start nothing.
    const other = new PilotSwarmClient({ store: "sqlite::memory:" });
    other._catalog = catalog;
    other.duroxideClient = duroxideClient;
    await other.resumeSession("s-dropped");
    await assert.rejects(() => other._ensureOrchestrationAndSend("s-dropped", "hello"), /missing from the catalog/);
    assert.deepEqual(starts, []);

    // A delete that fails does not hide the refusal.
    const softDelete = catalog.softDeleteSession;
    catalog.softDeleteSession = async () => { throw new Error("delete failed"); };
    await assert.rejects(
        () => client.createSession({ sessionId: "s-dropped-2", computeTarget: { targetId: "target-remote-1" } }),
        refusal("s-dropped-2"),
    );
    catalog.softDeleteSession = softDelete;
    // A row that was there before the refused create is not deleted.
    await client.createSession({ sessionId: "s-existing" });
    await assert.rejects(
        () => client.createSession({ sessionId: "s-existing", computeTarget: { targetId: "target-remote-1" } }),
        refusal("s-existing"),
    );
    assert.ok(catalog.rows.has("s-existing"));
    // The same catalog still creates a session without a target.
    const local = await client.createSession({});
    assert.ok(catalog.rows.has(local.sessionId));
});

test("PilotSwarmClient: a compute target never comes with a worker workspace, default folders or working directory", async () => {
    const catalog = fakeCatalog();
    const client = new PilotSwarmClient({ store: "sqlite::memory:", allowedAgentNames: ["analyst"] });
    client._catalog = catalog;
    client.duroxideClient = {
        async getInstanceInfo() { return { status: "Unknown" }; },
        async getStatus() { return {}; },
    };
    const target = { targetId: "target-remote-1" };
    const refused = (err) => err instanceof ComputeTargetError;
    const folders = [
        ["workspace", { workspace: { root: "git", folder: "repo" } }],
        ["defaults", { workspaceDefaults: { home: { root: "home", required: false } } }],
        ["cwd", { workingDirectory: "/worker/dir" }],
    ];

    // createSession refuses each before any catalog write; no default folders (null) is allowed.
    for (const [name, extra] of folders) {
        await assert.rejects(() => client.createSession({ sessionId: `sess-${name}`, computeTarget: target, ...extra }), refused, name);
        assert.equal(catalog.rows.has(`sess-${name}`), false, name);
    }
    const remote = await client.createSession({ computeTarget: target, workspaceDefaults: null });
    assert.deepEqual(catalog.creationConfigs.get(remote.sessionId)?.computeTarget, target);

    // resumeSession refuses a worker folder for a session whose stored config names a target, with or without repeating it.
    for (const [name, extra] of folders) {
        await assert.rejects(() => client.resumeSession(remote.sessionId, extra), refused, name);
        await assert.rejects(() => client.resumeSession(remote.sessionId, { computeTarget: target, ...extra }), refused, name);
    }
    // A local session still takes a workspace on resume.
    const local = await client.createSession({});
    await client.resumeSession(local.sessionId, { workspace: { root: "git", folder: "repo" } });

    // The merge before a send refuses what reaches it another way: a worker folder over a stored target, and a target added to a
    // session whose stored config names none.
    client.sessionConfigs.set(remote.sessionId, { workingDirectory: "/worker/dir" });
    await assert.rejects(() => client._ensureOrchestrationAndSend(remote.sessionId, "hello"), refused);
    client.sessionConfigs.set(local.sessionId, { computeTarget: target });
    await assert.rejects(() => client._ensureOrchestrationAndSend(local.sessionId, "hello"),
        (err) => refused(err) && /cannot change or add a compute target/.test(err.message));

    // createSessionForAgent passes a target through, with the same checks.
    const agentSession = await client.createSessionForAgent("analyst", { computeTarget: target });
    assert.deepEqual(catalog.creationConfigs.get(agentSession.sessionId)?.computeTarget, target);
    const before = catalog.rows.size;
    await assert.rejects(() => client.createSessionForAgent("analyst", { computeTarget: target, workspace: { root: "git", folder: "repo" } }), refused);
    assert.equal(catalog.rows.size, before);
});

test("PilotSwarmClient: computeTarget null names no compute target, as absent does, on create, create for an agent and resume", async () => {
    const catalog = fakeCatalog();
    const client = new PilotSwarmClient({ store: "sqlite::memory:", allowedAgentNames: ["analyst"] });
    client._catalog = catalog;
    client.duroxideClient = {
        async getInstanceInfo() { return { status: "Unknown" }; },
        async getStatus() { return {}; },
    };
    // A local session, which may take a workspace.
    const local = await client.createSession({ computeTarget: null, workspace: { root: "git", folder: "repo" } });
    assert.equal(catalog.creationConfigs.get(local.sessionId)?.computeTarget, undefined);
    assert.deepEqual(catalog.creationConfigs.get(local.sessionId)?.workspace, { schema: 1, root: "git", folder: "repo" });
    assert.equal(Object.hasOwn(client.sessionConfigs.get(local.sessionId), "computeTarget"), false);
    const agent = await client.createSessionForAgent("analyst", { computeTarget: null });
    assert.equal(catalog.creationConfigs.get(agent.sessionId)?.computeTarget, undefined);

    // A resume with null names none: a local session stays local, and a session on a target keeps its target.
    await client.resumeSession(local.sessionId, { computeTarget: null, workspace: { root: "git", folder: "other" } });
    assert.equal(Object.hasOwn(client.sessionConfigs.get(local.sessionId), "computeTarget"), false);
    const remote = await client.createSession({ computeTarget: { targetId: "target-remote-1" } });
    await client.resumeSession(remote.sessionId, { computeTarget: null });
    assert.equal(Object.hasOwn(client.sessionConfigs.get(remote.sessionId), "computeTarget"), false);
    assert.deepEqual(catalog.creationConfigs.get(remote.sessionId)?.computeTarget, { targetId: "target-remote-1" });
});

test("PilotSwarmClient.resumeSession: a stored config it cannot read is not taken for no target; the send decides", async () => {
    const catalog = fakeCatalog();
    const client = new PilotSwarmClient({ store: "sqlite::memory:" });
    client._catalog = catalog;
    const starts = [];
    client.duroxideClient = {
        async getInstanceInfo() { return { status: "Unknown" }; },
        async getStatus() { return {}; },
        async startOrchestrationVersioned(id) { starts.push(id); },
        async enqueueEvent() {},
    };
    const target = { targetId: "target-remote-1" };
    const remote = await client.createSession({ computeTarget: target });

    // Another client, with no config of this session, while the stored config cannot be read.
    const other = new PilotSwarmClient({ store: "sqlite::memory:" });
    other._catalog = catalog;
    other.duroxideClient = client.duroxideClient;
    const read = catalog.getSessionCreationConfig;
    catalog.getSessionCreationConfig = async () => { throw new Error("catalog unavailable"); };
    await other.resumeSession(remote.sessionId, { computeTarget: target });
    // The send reads it again and refuses to start what it cannot read.
    await assert.rejects(() => other._ensureOrchestrationAndSend(remote.sessionId, "hello"), /catalog unavailable/);
    assert.deepEqual(starts, []);

    // A changed target accepted during the outage is still refused once the stored config reads again.
    await other.resumeSession(remote.sessionId, { computeTarget: { targetId: "target-other" } });
    catalog.getSessionCreationConfig = read;
    await assert.rejects(() => other._ensureOrchestrationAndSend(remote.sessionId, "hello"),
        (err) => err instanceof ComputeTargetError && /cannot change or add a compute target/.test(err.message));
    assert.deepEqual(starts, []);
});

test("PilotSwarmClient in web mode: a compute target is refused on create, create for an agent and resume, before any call; null or absent is not", async () => {
    const calls = [];
    const api = { async call(name, params) { calls.push({ name, params }); return { sessionId: "web-1" }; } };
    const client = new PilotSwarmClient({ apiUrl: "http://example.invalid", api });
    assert.ok(client instanceof WebPilotSwarmClient);
    const target = { targetId: "target-remote-1" };
    const refused = (method) => (err) => err.code === "WEB_MODE_UNSUPPORTED"
        && err.message === `${method}({ computeTarget }) is not available over the Web API — compute targets are direct-mode only.`;
    await assert.rejects(() => client.createSession({ computeTarget: target }), refused("createSession"));
    await assert.rejects(() => client.createSessionForAgent("analyst", { computeTarget: target }), refused("createSessionForAgent"));
    await assert.rejects(() => client.resumeSession("web-1", { computeTarget: target }), refused("resumeSession"));
    assert.deepEqual(calls, [], "nothing reaches the Web API");

    // null or absent names no target: the calls go out as before, with no computeTarget.
    await client.createSession({ computeTarget: null, model: "m" });
    await client.createSession();
    await client.createSessionForAgent("analyst", { computeTarget: null });
    await client.resumeSession("web-1", { computeTarget: null });
    await client.resumeSession("web-1");
    assert.deepEqual(calls.map((c) => c.name), ["createSession", "createSession", "createSessionForAgent", "getSession", "getSession"]);
    assert.ok(calls.every((c) => !Object.hasOwn(c.params ?? {}, "computeTarget")));
});

test("createChangesComputePlacement: a create may repeat a session's compute target, never add, change or remove it", () => {
    const remote = { model: "m", computeTarget: { targetId: "t-a" } };
    const local = { model: "m" };
    // A new row takes whatever placement its create writes.
    assert.equal(createChangesComputePlacement(null, remote), false);
    assert.equal(createChangesComputePlacement(null, local), false);
    // A create that writes no config changes nothing.
    assert.equal(createChangesComputePlacement({ creationConfig: remote }, null), false);
    assert.equal(createChangesComputePlacement({ creationConfig: null }, undefined), false);
    // Repeating is allowed.
    assert.equal(createChangesComputePlacement({ creationConfig: remote }, { computeTarget: { targetId: "t-a" } }), false);
    assert.equal(createChangesComputePlacement({ creationConfig: null }, local), false);
    assert.equal(createChangesComputePlacement({ creationConfig: local }, local), false);
    // Adding to an existing row (even one with no stored config), changing and removing are not.
    assert.equal(createChangesComputePlacement({ creationConfig: null }, remote), true);
    assert.equal(createChangesComputePlacement({ creationConfig: local }, remote), true);
    assert.equal(createChangesComputePlacement({ creationConfig: remote }, { computeTarget: { targetId: "t-b" } }), true);
    assert.equal(createChangesComputePlacement({ creationConfig: remote }, local), true);
});

/**
 * A pool whose transaction client records each statement and answers the reads createSession makes. `writtenElsewhere`: another transaction
 * inserted the row after the create's first read found none.
 */
function recordingPool({ creationConfigColumn = true, rowBefore = false, storedConfig = null, writtenElsewhere = false } = {}) {
    const statements = [];
    let connects = 0;
    const client = {
        async query(sql) {
            const text = String(sql).replace(/\s+/g, " ").trim();
            statements.push(text);
            if (/^SELECT deleted_at FROM/.test(text)) return { rows: rowBefore ? [{ deleted_at: null }] : [] };
            if (/^SELECT creation_config FROM/.test(text)) return { rows: [{ creation_config: storedConfig }] };
            if (/^SELECT creation_config, xmin/.test(text)) {
                return { rows: [{ creation_config: storedConfig, written_here: !rowBefore && !writtenElsewhere }] };
            }
            return { rows: [] };
        },
        release() {},
    };
    return {
        statements,
        connects: () => connects,
        async query(sql) {
            return { rows: [{ supported: /information_schema\.columns/.test(String(sql)) ? creationConfigColumn : true }] };
        },
        async connect() { connects += 1; return client; },
    };
}

test("PgSessionCatalog.createSession: placement is refused before any write on a database without creation configs, and is fixed once a row exists", async () => {
    const remote = { model: "m", computeTarget: { targetId: "t-a" } };
    const writesConfig = (statements) => statements.some((sql) => /SET creation_config = /.test(sql));

    // A database that predates creation configs cannot hold the target: refused before a transaction starts.
    const legacy = recordingPool({ creationConfigColumn: false });
    await assert.rejects(new PgSessionCatalog(legacy, "s").createSession("s-1", { creationConfig: remote }), ComputeTargetError);
    assert.equal(legacy.connects(), 0);
    // A session without a target is created there as before.
    await new PgSessionCatalog(legacy, "s").createSession("s-1", { creationConfig: { model: "m" } });
    assert.equal(legacy.connects(), 1);

    // A new row: its existence is read under the create's advisory lock, then the target is written.
    const fresh = recordingPool();
    await new PgSessionCatalog(fresh, "s").createSession("s-2", { creationConfig: remote });
    assert.match(fresh.statements[1], /pg_advisory_xact_lock/);
    assert.match(fresh.statements[2], /^SELECT deleted_at FROM "s"\.sessions WHERE session_id = \$1 FOR UPDATE$/);
    assert.ok(writesConfig(fresh.statements));
    assert.equal(fresh.statements.at(-1), "COMMIT");

    // An existing row with no stored creation config: adding a target is refused, and nothing is written.
    const legacyRow = recordingPool({ rowBefore: true, storedConfig: null });
    await assert.rejects(new PgSessionCatalog(legacyRow, "s").createSession("s-3", { creationConfig: remote }),
        (err) => err instanceof ComputeTargetError && /cannot change or add a compute target/.test(err.message));
    assert.equal(writesConfig(legacyRow.statements), false);
    assert.ok(legacyRow.statements.includes("ROLLBACK"));

    // A create that names no target (it takes no advisory lock) inserts the row, with no config, between this create's first read and its
    // insert: the row is not this create's, so the target is refused and nothing is written.
    const raced = recordingPool({ rowBefore: false, storedConfig: null, writtenElsewhere: true });
    await assert.rejects(new PgSessionCatalog(raced, "s").createSession("s-3b", { creationConfig: remote }),
        (err) => err instanceof ComputeTargetError && /cannot change or add a compute target/.test(err.message));
    assert.ok(raced.statements.some((sql) => /^SELECT creation_config, xmin::text::bigint = txid_current\(\) % 4294967296 AS written_here FROM/.test(sql)));
    assert.equal(writesConfig(raced.statements), false);
    assert.ok(raced.statements.includes("ROLLBACK"));

    // A changed target is refused; the same target is accepted.
    const changed = recordingPool({ rowBefore: true, storedConfig: { computeTarget: { targetId: "t-b" } } });
    await assert.rejects(new PgSessionCatalog(changed, "s").createSession("s-4", { creationConfig: remote }), ComputeTargetError);
    const repeated = recordingPool({ rowBefore: true, storedConfig: remote });
    await new PgSessionCatalog(repeated, "s").createSession("s-4", { creationConfig: remote });
    assert.ok(writesConfig(repeated.statements));

    // A create that names no target takes no extra lock or read, and reads the row as before; over a row without a target it writes as before.
    const plain = recordingPool({ rowBefore: true, storedConfig: null });
    await new PgSessionCatalog(plain, "s").createSession("s-5", { creationConfig: { model: "m" } });
    assert.equal(plain.statements.some((sql) => /pg_advisory_xact_lock|SELECT deleted_at|xmin/.test(sql)), false);
    assert.ok(plain.statements.includes('SELECT creation_config FROM "s".sessions WHERE session_id = $1 FOR UPDATE'));
    assert.ok(writesConfig(plain.statements));
});

test("SessionManager: remote binding strips worker paths/MCP/skills, enforces ABA token, cleans up on shutdown, and a destroy releases nothing", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-compute-sm-"));
    try {
        const createdConfigs = [];
        const destroyedHandles = [];
        const makeFakeClient = (tag) => ({
            async createSession(cfg) {
                createdConfigs.push({ tag, cfg });
                return {
                    sessionId: cfg.sessionId,
                    on() { return () => {}; },
                    async disconnect() { destroyedHandles.push(tag); },
                    async destroy() { destroyedHandles.push(tag); },
                };
            },
            async resumeSession(id, cfg) {
                createdConfigs.push({ tag, resumed: id, cfg });
                return {
                    sessionId: id,
                    on() { return () => {}; },
                    async disconnect() { destroyedHandles.push(tag); },
                    async destroy() { destroyedHandles.push(tag); },
                };
            },
        });

        const releases = [];
        const registry = new ComputeRegistry({
            targets: [sampleTarget()],
            providers: [{
                kind: "provider-alpha",
                supportedStatePolicies: ["store-owned"],
                async releaseSession(req) { releases.push(req); },
            }],
        });

        const manager = new SessionManager(
            undefined,
            null,
            {
                provider: { type: "openai", baseUrl: "https://models.example.test/v1", apiKey: "sk-secret-value" },
                skillDirectories: [tmpDir],
                baseMcpServers: { localTool: { command: "echo", args: ["hi"] } },
            },
            tmpDir,
        );
        manager.setFactStore({
            storeFact: async () => ({ stored: true }),
            readFacts: async () => [],
            deleteFact: async () => ({ deleted: true }),
        });
        manager.setComputeRegistry(registry);

        // Unbound session naming a computeTarget is refused before any local side effects.
        await assert.rejects(
            () => manager.getOrCreate("s-remote", { computeTarget: { targetId: "target-remote-1" } }, { turnIndex: 0 }),
            (err) => isRemoteRuntimeError(err) && err.code === "REMOTE_RUNTIME_UNAVAILABLE" && err.terminal === false,
        );

        // Bind turn 1 and verify isolation of the config sent to the remote CopilotClient.
        const token1 = manager.bindRemoteRuntime("s-remote", { client: makeFakeClient("c1") }, { targetId: "target-remote-1", resume: false });
        assert.equal(typeof token1, "symbol");
        assert.throws(
            () => manager.bindRemoteRuntime("s-remote", { client: makeFakeClient("dup") }, { targetId: "target-remote-1", resume: false }),
            (err) => isRemoteRuntimeError(err) && err.code === "REMOTE_RUNTIME_BOUND" && err.terminal === false,
        );

        await manager.getOrCreate("s-remote", {
            computeTarget: { targetId: "target-remote-1" },
            model: "remote-model",
            workingDirectory: "/worker/secret/path",
            workspaceAttach: {
                path: "/worker/home",
                homeIsWorkingFolder: true,
                extras: [{ name: "shared", path: "/worker/shared" }],
            },
        }, { turnIndex: 0 });

        assert.equal(createdConfigs.length, 1);
        const sent = createdConfigs[0].cfg;
        assert.equal(sent.workingDirectory, undefined, "worker workingDirectory must not cross to remote");
        assert.equal(sent.additionalDirectories, undefined, "worker additionalDirectories must not cross to remote");
        assert.equal(sent.skillDirectories, undefined, "worker skillDirectories must not cross to remote");
        assert.equal(sent.mcpServers, undefined, "worker MCP servers must not cross to remote");
        assert.equal(sent.enableFileHooks, false);
        assert.equal(sent.skipCustomInstructions, true);
        assert.ok(!JSON.stringify(sent).includes("sk-secret-value"), "real API key never reaches remote config");

        // Per-session request handler rejects a mismatched sessionId.
        const scopedHandler = manager.createRemoteModelRequestHandler("s-remote");
        await assert.rejects(
            () => scopedHandler.sendRequest(
                new Request("https://models.example.test/v1/chat/completions", { method: "POST", body: "{}" }),
                { requestId: "r1", sessionId: "s-other", transport: "http", url: "", headers: {}, signal: new AbortController().signal },
            ),
            /does not match this runtime's bound session/,
        );

        // Release with a wrong token, or none, is a no-op; release with right token detaches cleanly.
        await manager.releaseRemoteRuntime("s-remote", Symbol("stale-token"));
        await manager.releaseRemoteRuntime("s-remote", undefined);
        assert.equal(manager.hasRemoteRuntime("s-remote"), true);
        assert.throws(() => manager.createRemoteModelRequestHandler(undefined),
            (err) => isRemoteRuntimeError(err) && err.code === "REMOTE_RUNTIME_INVALID");
        await manager.releaseRemoteRuntime("s-remote", token1);
        assert.equal(manager.hasRemoteRuntime("s-remote"), false);
        assert.deepEqual(destroyedHandles, ["c1"]);

        // Re-bind and verify shutdown() clears bindings and grants.
        manager.bindRemoteRuntime("s-remote", { client: makeFakeClient("c2") }, { targetId: "target-remote-1", resume: true });
        await manager.shutdown();
        assert.equal(manager.hasRemoteRuntime("s-remote"), false);

        // A destroy is not a deletion: neither a plain local session nor one whose config names a computeTarget tells a provider.
        await manager.destroySession("s-local-never-remote");
        manager.setConfig("s-remote-del", { computeTarget: { targetId: "target-remote-1" } });
        await manager.destroySession("s-remote-del");
        assert.deepEqual(releases, []);

        // A deleted session is released to the provider of its target.
        await manager.releaseDeletedSession("s-remote-del", "target-remote-1");
        assert.deepEqual(releases, [{ sessionId: "s-remote-del", targetId: "target-remote-1", reason: "deleted" }]);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

/** A session on the enabled compute target, with the model its remote runtime's requests are held to. */
const REMOTE_TARGET = { computeTarget: { targetId: "target-remote-1" }, model: "remote-model" };

/** A SessionManager with one enabled compute target, served by `provider`, whose model provider the worker can broker. */
function remoteManager(tmpDir, { factStore = true, sessionStore = null, provider = { kind: "provider-alpha", supportedStatePolicies: ["store-owned"] } } = {}) {
    const manager = new SessionManager(undefined, sessionStore,
        { provider: { type: "openai", baseUrl: "https://models.example.test/v1", apiKey: "sk-secret-value" } }, tmpDir);
    if (factStore) {
        manager.setFactStore({ storeFact: async () => ({ stored: true }), readFacts: async () => [], deleteFact: async () => ({ deleted: true }) });
    }
    manager.setComputeRegistry(new ComputeRegistry({ targets: [sampleTarget()], providers: [provider] }));
    return manager;
}

/**
 * A store-owned compute provider: each open leases `provider.client` on a sandbox that holds the stored head, a warm one or, when `cold`, a new one
 * that hydrates it from the stored archive. Opens, hydrates, invalidations and closes are logged; each open's request handler is kept in
 * `provider.handlers`.
 */
function storeOwnedProvider(log, { cold = false } = {}) {
    const provider = {
        kind: "provider-alpha",
        supportedStatePolicies: ["store-owned"],
        client: { async createSession(cfg) { return remoteHandle(cfg.sessionId); }, async resumeSession(id) { return remoteHandle(id); } },
        handlers: [],
        async openStoreOwned(request) {
            log.push("open");
            provider.handlers.push(request.requestHandler);
            if (cold && request.expectedHead) {
                const archive = await request.readArchive();
                log.push(`hydrate:v${archive.version}`);
            }
            return {
                client: provider.client,
                hostId: "host-1",
                reusedWarm: !cold && request.expectedHead !== null,
                hydratedHead: request.expectedHead,
                async dehydrateArchive() { return { archiveBytes: new Uint8Array([1, 2, 3]), codec: "gzip" }; },
                invalidateWarmCache(reason) { log.push(`invalidate:${reason}`); },
                async close() { log.push("close"); },
            };
        },
    };
    return provider;
}

/**
 * runTurn (or `activity`) on a SessionManager whose one enabled target is store-owned and served by `provider`, with a session store that keeps
 * opaque archives. `run(sessionId, turnIndex, input)`: the session's turn `turnIndex`, under a turn key of its own; `input` adds to the activity's input.
 */
function storeOwnedTurns(tmpDir, provider, { catalog = null, storeUrl, activity = "runTurn", userAgents } = {}) {
    const sessionStore = new FilesystemSessionStore(path.join(tmpDir, "store"), tmpDir);
    const manager = remoteManager(tmpDir, { sessionStore, provider });
    const handlers = new Map();
    registerActivities({ registerActivity: (name, fn) => handlers.set(name, fn) }, manager, sessionStore, undefined, catalog, undefined, storeUrl,
        undefined, undefined, undefined, undefined, undefined, userAgents);
    const ctx = { traceInfo() {}, traceWarn() {}, isCancelled: () => false };
    return {
        manager,
        sessionStore,
        handlers,
        ctx,
        run: (sessionId, turnIndex, input = {}) => handlers.get(activity)(ctx, {
            sessionId, prompt: "hello", config: { ...REMOTE_TARGET }, turnIndex, snapshot: { turnKey: `${sessionId}-turn-${turnIndex}` }, ...input,
        }),
    };
}

/** A started remote Copilot client of its own; each native session's disconnect is logged and waits for `disconnect` when given. */
function fakeRemoteClient(tag, log, { disconnect, createSession } = {}) {
    const session = (sessionId) => ({
        sessionId,
        on() { return () => {}; },
        async disconnect() { log.push(`disconnect:${tag}`); await disconnect; },
        async destroy() {},
    });
    return {
        async createSession(cfg) { if (createSession) await createSession(); return session(cfg.sessionId); },
        async resumeSession(id) { return session(id); },
    };
}

/** Whether the session holds a model grant now: a request to another origin is refused by the grant check when it does, before it when not. */
function grantState(manager, sessionId) {
    return manager.createRemoteModelRequestHandler(sessionId).sendRequest(
        new Request("https://elsewhere.example.test/v1/chat/completions", { method: "POST", body: "{}" }),
        { requestId: "r1", sessionId, transport: "http", url: "", headers: {}, signal: new AbortController().signal },
    ).then(() => "sent", (err) => (/refusing a model request to/.test(err.message) ? "granted" : "none"));
}

test("SessionManager: a release forgets only its own turn's warm session, and a hung disconnect holds it no longer than its deadline", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-compute-race-"));
    try {
        const manager = remoteManager(tmpDir);
        manager.remoteReleaseDeadlineMs = 50;
        const log = [];
        let finishDisconnect;
        const held = new Promise((resolve) => { finishDisconnect = resolve; });
        const first = manager.bindRemoteRuntime("s-race", { client: fakeRemoteClient("c1", log, { disconnect: held }) }, { targetId: "target-remote-1", resume: false });
        const firstWarm = await manager.getOrCreate("s-race", REMOTE_TARGET, { turnIndex: 0 });
        assert.equal(await grantState(manager, "s-race"), "granted");

        // The release ends the binding and its grant at once; the next turn binds and opens while the first disconnect still hangs.
        const releasing = manager.releaseRemoteRuntime("s-race", first);
        assert.equal(manager.hasRemoteRuntime("s-race"), false);
        assert.equal(await grantState(manager, "s-race"), "none");
        const second = manager.bindRemoteRuntime("s-race", { client: fakeRemoteClient("c2", log) }, { targetId: "target-remote-1", resume: true });
        const secondWarm = await manager.getOrCreate("s-race", REMOTE_TARGET, { turnIndex: 1 });
        assert.notEqual(secondWarm, firstWarm);

        const settled = await Promise.race([releasing.then(() => true), new Promise((resolve) => setTimeout(() => resolve(false), 2_000))]);
        assert.equal(settled, true, "a hung disconnect does not hold the release past its deadline");
        assert.deepEqual(log, ["disconnect:c1"]);
        finishDisconnect();
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.equal(manager.get("s-race"), secondWarm, "the first turn's release never removes the next turn's warm session");
        assert.equal(await grantState(manager, "s-race"), "granted");

        await manager.releaseRemoteRuntime("s-race", second);
        assert.equal(manager.get("s-race"), null);
        assert.equal(await grantState(manager, "s-race"), "none");
        assert.deepEqual(log, ["disconnect:c1", "disconnect:c2"]);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("SessionManager: an open whose binding ends while its native session opens (a shutdown, a release) publishes no warm session", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-compute-late-"));
    try {
        const unavailable = (err) => isRemoteRuntimeError(err) && err.code === "REMOTE_RUNTIME_UNAVAILABLE" && err.terminal === false;
        /** A remote client whose native create waits until the test lets it answer. */
        const pendingClient = (tag, log) => {
            let started;
            let finish;
            const createStarted = new Promise((resolve) => { started = resolve; });
            const gate = new Promise((resolve) => { finish = resolve; });
            const client = fakeRemoteClient(tag, log, { createSession: async () => { started(); await gate; } });
            return { client, createStarted, finish };
        };

        // A shutdown clears the bindings and the warm sessions without the session lock.
        const log = [];
        const stopped = remoteManager(tmpDir);
        const first = pendingClient("c1", log);
        stopped.bindRemoteRuntime("s-late", { client: first.client }, { targetId: "target-remote-1", resume: false });
        const opening = stopped.getOrCreate("s-late", REMOTE_TARGET, { turnIndex: 0 });
        await first.createStarted;
        await stopped.shutdown();
        first.finish();
        await assert.rejects(opening, unavailable);
        assert.equal(stopped.get("s-late"), null, "no warm handle outlives the shutdown");
        assert.deepEqual(stopped.activeSessionIds(), []);
        assert.deepEqual(log, ["disconnect:c1"], "what the open made is disconnected");
        assert.equal(await grantState(stopped, "s-late"), "none");

        // A release, then the next turn's binding, while the open is in flight: the old open takes nothing of the new turn's.
        const manager = remoteManager(tmpDir);
        const second = pendingClient("c2", log);
        const token = manager.bindRemoteRuntime("s-late", { client: second.client }, { targetId: "target-remote-1", resume: false });
        const released = manager.getOrCreate("s-late", REMOTE_TARGET, { turnIndex: 0 });
        await second.createStarted;
        await manager.releaseRemoteRuntime("s-late", token);
        const next = manager.bindRemoteRuntime("s-late", { client: fakeRemoteClient("c3", log) }, { targetId: "target-remote-1", resume: false });
        second.finish();
        await assert.rejects(released, unavailable);
        assert.equal(manager.get("s-late"), null);
        assert.equal(manager.hasRemoteRuntime("s-late"), true, "the next turn's binding stays");
        assert.deepEqual(log, ["disconnect:c1", "disconnect:c2"]);
        const nextWarm = await manager.getOrCreate("s-late", REMOTE_TARGET, { turnIndex: 0 });
        assert.equal(manager.get("s-late"), nextWarm);
        assert.equal(await grantState(manager, "s-late"), "granted");
        await manager.releaseRemoteRuntime("s-late", next);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("SessionManager: a remote handle whose disconnect hangs holds a later open, a destroy, an invalidation or a drop no longer than its deadline", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-compute-stale-"));
    try {
        const manager = remoteManager(tmpDir);
        manager.remoteReleaseDeadlineMs = 50;
        const log = [];
        const hung = new Promise(() => {});
        const within = (promise) => Promise.race([promise.then(() => true), new Promise((resolve) => setTimeout(() => resolve(false), 2_000))]);

        // The same turn opens again: the handle its first open left is stale, and its disconnect never answers.
        manager.bindRemoteRuntime("s-stale", { client: fakeRemoteClient("c1", log, { disconnect: hung }) }, { targetId: "target-remote-1", resume: true });
        const firstWarm = await manager.getOrCreate("s-stale", REMOTE_TARGET, { turnIndex: 0 });
        const reopening = manager.getOrCreate("s-stale", REMOTE_TARGET, { turnIndex: 1 });
        assert.equal(await within(reopening), true, "a stale handle's hung disconnect does not hold the next open");
        const secondWarm = await reopening;
        assert.notEqual(secondWarm, firstWarm);
        assert.equal(manager.get("s-stale"), secondWarm);

        // A destroy ends the binding and its grant, and waits for the hung disconnect no longer than the deadline.
        assert.equal(await within(manager.destroySession("s-stale")), true, "a hung disconnect does not hold a destroy");
        assert.equal(manager.get("s-stale"), null);
        assert.equal(manager.hasRemoteRuntime("s-stale"), false);
        assert.equal(await grantState(manager, "s-stale"), "none");

        // An invalidation with no deadline of its own gets the remote one.
        const token = manager.bindRemoteRuntime("s-stale", { client: fakeRemoteClient("c2", log, { disconnect: hung }) }, { targetId: "target-remote-1", resume: true });
        await manager.getOrCreate("s-stale", REMOTE_TARGET, { turnIndex: 2 });
        assert.equal(await within(manager.invalidateWarmSession("s-stale")), true, "a hung disconnect does not hold an invalidation");
        assert.equal(manager.get("s-stale"), null);
        assert.deepEqual(log, ["disconnect:c1", "disconnect:c1", "disconnect:c2"]);

        // A drop of the warm session (a failed open of the next turn, a hydrate) neither.
        await manager.getOrCreate("s-stale", REMOTE_TARGET, { turnIndex: 3 });
        assert.equal(await within(manager.dropWarmSession("s-stale")), true, "a hung disconnect does not hold a drop");
        assert.equal(manager.get("s-stale"), null);
        assert.deepEqual(log, ["disconnect:c1", "disconnect:c1", "disconnect:c2", "disconnect:c2"]);
        await manager.releaseRemoteRuntime("s-stale", token);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("SessionManager: a remote open that does not answer within its deadline fails for a retry and frees the session; a late handle is never published", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-compute-open-deadline-"));
    try {
        const manager = remoteManager(tmpDir);
        manager.remoteOpenDeadlineMs = 50;
        manager.remoteReleaseDeadlineMs = 50;
        const log = [];
        const unavailable = (err) => isRemoteRuntimeError(err) && err.code === "REMOTE_RUNTIME_UNAVAILABLE" && err.terminal === false;
        const settled = (promise) => Promise.race([promise.then(() => true, () => true), new Promise((resolve) => setTimeout(() => resolve(false), 2_000))]);
        const bind = (client) => manager.bindRemoteRuntime("s-open-deadline", { client }, { targetId: "target-remote-1", resume: false });

        // An open that never answers.
        const hung = bind(fakeRemoteClient("c1", log, { createSession: () => new Promise(() => {}) }));
        const opening = manager.getOrCreate("s-open-deadline", REMOTE_TARGET, { turnIndex: 0 });
        assert.equal(await settled(opening), true, "a hung open does not hold the turn past its deadline");
        await assert.rejects(opening, unavailable);
        assert.equal(manager.get("s-open-deadline"), null);
        assert.equal(await grantState(manager, "s-open-deadline"), "none");
        await manager.releaseRemoteRuntime("s-open-deadline", hung);
        // The next binding opens: the session lock is free.
        const next = bind(fakeRemoteClient("c2", log));
        const nextWarm = await manager.getOrCreate("s-open-deadline", REMOTE_TARGET, { turnIndex: 0 });
        assert.equal(manager.get("s-open-deadline"), nextWarm);
        await manager.releaseRemoteRuntime("s-open-deadline", next);

        // An open that answers after its deadline, once the next binding has opened.
        let answer;
        const late = bind(fakeRemoteClient("c3", log, { createSession: () => new Promise((resolve) => { answer = resolve; }) }));
        await assert.rejects(manager.getOrCreate("s-open-deadline", REMOTE_TARGET, { turnIndex: 0 }), unavailable);
        await manager.releaseRemoteRuntime("s-open-deadline", late);
        const after = bind(fakeRemoteClient("c4", log));
        const afterWarm = await manager.getOrCreate("s-open-deadline", REMOTE_TARGET, { turnIndex: 0 });
        answer();
        await new Promise((resolve) => setTimeout(resolve, 20));
        assert.equal(manager.get("s-open-deadline"), afterWarm, "the late handle is never published");
        assert.deepEqual(log, ["disconnect:c2", "disconnect:c3"], "the late handle is disconnected");
        assert.equal(await grantState(manager, "s-open-deadline"), "granted");
        await manager.releaseRemoteRuntime("s-open-deadline", after);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("SessionManager: a remote open that fails after its model grant drops the grant, and an open whose binding went gets none", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-compute-grant-"));
    try {
        const log = [];
        // The native create fails.
        const manager = remoteManager(tmpDir);
        const token = manager.bindRemoteRuntime("s-fail", {
            client: fakeRemoteClient("c1", log, { createSession: async () => { throw new Error("remote create failed"); } }),
        }, { targetId: "target-remote-1", resume: false });
        await assert.rejects(manager.getOrCreate("s-fail", REMOTE_TARGET, { turnIndex: 0 }), (err) => isRemoteRuntimeError(err)
            && err.code === "REMOTE_RUNTIME_UNAVAILABLE" && err.terminal === false && /remote create failed/.test(err.cause?.message));
        assert.equal(await grantState(manager, "s-fail"), "none");
        assert.equal(manager.get("s-fail"), null);
        assert.equal(manager.hasRemoteRuntime("s-fail"), true, "the binding stays for its owner to release");
        await manager.releaseRemoteRuntime("s-fail", token);

        // A step after the native create, before the warm session is stored, fails.
        const later = manager.bindRemoteRuntime("s-fail", { client: fakeRemoteClient("c2", log) }, { targetId: "target-remote-1", resume: false });
        const skillCatalog = manager._skillCatalogForSession;
        manager._skillCatalogForSession = async () => { throw new Error("skill catalog unavailable"); };
        await assert.rejects(manager.getOrCreate("s-fail", REMOTE_TARGET, { turnIndex: 0 }), /skill catalog unavailable/);
        assert.equal(await grantState(manager, "s-fail"), "none");
        assert.equal(manager.get("s-fail"), null);
        // The same binding opens on a later try, and keeps its grant.
        manager._skillCatalogForSession = skillCatalog;
        await manager.getOrCreate("s-fail", REMOTE_TARGET, { turnIndex: 0 });
        assert.equal(await grantState(manager, "s-fail"), "granted");
        await manager.releaseRemoteRuntime("s-fail", later);

        // A step between the grant and the native create fails (no fact store).
        const early = remoteManager(tmpDir, { factStore: false });
        early.bindRemoteRuntime("s-early", { client: fakeRemoteClient("c3", log) }, { targetId: "target-remote-1", resume: false });
        await assert.rejects(early.getOrCreate("s-early", REMOTE_TARGET, { turnIndex: 0 }), /factStore must be initialized/);
        assert.equal(await grantState(early, "s-early"), "none");

        // The binding is cleared while the open is in flight, as a shutdown does: the open gets no grant and may be retried.
        const cleared = remoteManager(tmpDir);
        cleared.bindRemoteRuntime("s-cleared", { client: fakeRemoteClient("c4", log) }, { targetId: "target-remote-1", resume: false });
        const resolveProvider = cleared._resolveProviderConfig;
        cleared._resolveProviderConfig = function (model) { this.remote.clear(); return resolveProvider.call(this, model); };
        await assert.rejects(cleared.getOrCreate("s-cleared", REMOTE_TARGET, { turnIndex: 0 }),
            (err) => isRemoteRuntimeError(err) && err.code === "REMOTE_RUNTIME_UNAVAILABLE" && err.terminal === false);
        assert.equal(await grantState(cleared, "s-cleared"), "none");
        assert.equal(cleared.get("s-cleared"), null);
        assert.deepEqual(log, ["disconnect:c2"]);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("SessionManager: a remote session's grant holds the model the worker resolved for its turn and its provider's API version", async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-compute-model-"));
    const received = [];
    const server = http.createServer((req, res) => {
        let body = "";
        req.on("data", (chunk) => { body += chunk; });
        req.on("end", () => {
            received.push({ url: req.url, apiKey: req.headers["api-key"], body });
            res.writeHead(200, { "content-type": "application/json" });
            res.end("{}");
        });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    try {
        // A deployment-routed provider: the worker adds the deployment to the base URL, and the session's model is the deployment's name.
        const base = `http://127.0.0.1:${server.address().port}/models`;
        const manager = remoteManager(tmpDir);
        manager.setModelProviders(new ModelProviderRegistry({ providers: [
            { id: "p-deploy", type: "azure", baseUrl: base, apiKey: "sk-deploy-key", apiVersion: "2025-01-01", models: ["deploy-1"] },
        ] }));
        const created = [];
        const token = manager.bindRemoteRuntime("s-model", { client: {
            async createSession(cfg) { created.push(cfg); return remoteHandle(cfg.sessionId); },
            async resumeSession() { throw new Error("unexpected resume"); },
        } }, { targetId: "target-remote-1", resume: false });
        await manager.getOrCreate("s-model", { ...REMOTE_TARGET, model: "p-deploy:deploy-1" }, { turnIndex: 0 });
        assert.equal(created[0].model, "deploy-1");
        assert.equal(created[0].provider.baseUrl, `${base}/deployments/deploy-1`);
        assert.deepEqual(created[0].provider.azure, { apiVersion: "2025-01-01" });

        const handler = manager.createRemoteModelRequestHandler("s-model");
        const chat = `${base}/deployments/deploy-1/chat/completions`;
        const send = (url, model) => handler.sendRequest(new Request(url, {
            method: "POST", body: JSON.stringify({ model, messages: [] }), headers: { "api-key": created[0].provider.apiKey, "content-type": "application/json" },
        }), { requestId: "r1", sessionId: "s-model", transport: "http", url: "", headers: {}, signal: new AbortController().signal });

        assert.equal((await send(`${chat}?api-version=2025-01-01`, "deploy-1")).status, 200);
        assert.deepEqual(received.map(({ url, apiKey }) => ({ url, apiKey })), [
            { url: "/models/deployments/deploy-1/chat/completions?api-version=2025-01-01", apiKey: "sk-deploy-key" },
        ]);
        // Another model, the session's qualified reference (not the name its runtime was created with), another API version or none.
        await assert.rejects(send(`${chat}?api-version=2025-01-01`, "deploy-2"), /names another model than this session's \(deploy-1\)/);
        await assert.rejects(send(`${chat}?api-version=2025-01-01`, "p-deploy:deploy-1"), /names another model/);
        await assert.rejects(send(`${chat}?api-version=2024-10-21`, "deploy-1"), /its query is not exactly/);
        await assert.rejects(send(chat, "deploy-1"), /its query is not exactly/);
        assert.equal(received.length, 1, "nothing else reached the model provider");
        await manager.releaseRemoteRuntime("s-model", token);

        // A session that names no model gets no grant: its runtime's requests could not be held to one.
        const unnamed = remoteManager(tmpDir);
        unnamed.bindRemoteRuntime("s-unnamed", { client: { async createSession() { throw new Error("unexpected create"); }, async resumeSession() {} } },
            { targetId: "target-remote-1", resume: false });
        await assert.rejects(unnamed.getOrCreate("s-unnamed", { computeTarget: REMOTE_TARGET.computeTarget }, { turnIndex: 0 }),
            (err) => isRemoteRuntimeError(err) && err.code === "REMOTE_RUNTIME_REFUSED" && /names no model/.test(err.message));
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("SessionManager: a binding names its compute target and whether the remote holds the conversation; one bound for another target is refused, before any local effect", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-compute-target-"));
    try {
        const manager = remoteManager(tmpDir);
        const log = [];
        const invalid = (err) => isRemoteRuntimeError(err) && err.code === "REMOTE_RUNTIME_INVALID";
        assert.throws(() => manager.bindRemoteRuntime("s-other", { client: fakeRemoteClient("c0", log) }), invalid);
        assert.throws(() => manager.bindRemoteRuntime("s-other", { client: fakeRemoteClient("c0", log) }, { resume: false }), invalid);
        assert.throws(() => manager.bindRemoteRuntime("s-other", { client: fakeRemoteClient("c0", log) }, { targetId: "not an id", resume: false }), invalid);
        // Whether the remote holds the conversation is part of every binding.
        assert.throws(() => manager.bindRemoteRuntime("s-other", { client: fakeRemoteClient("c0", log) }, { targetId: "target-remote-1" }), invalid);
        assert.throws(() => manager.bindRemoteRuntime("s-other", { client: fakeRemoteClient("c0", log) }, { targetId: "target-remote-1", resume: "yes" }), invalid);
        assert.equal(manager.hasRemoteRuntime("s-other"), false);

        const token = manager.bindRemoteRuntime("s-other", { client: fakeRemoteClient("c1", log) }, { targetId: "target-other", resume: false });
        await assert.rejects(manager.getOrCreate("s-other", REMOTE_TARGET, { turnIndex: 0 }),
            (err) => isRemoteRuntimeError(err) && err.code === "REMOTE_RUNTIME_REFUSED" && err.terminal === true && /another compute target/.test(err.message));
        assert.throws(() => manager.requireRemoteRuntime("s-other", REMOTE_TARGET.computeTarget),
            (err) => isRemoteRuntimeError(err) && err.code === "REMOTE_RUNTIME_REFUSED");
        assert.equal(await grantState(manager, "s-other"), "none");
        assert.equal(fs.existsSync(path.join(tmpDir, "s-other")), false);
        await manager.releaseRemoteRuntime("s-other", token);
        assert.deepEqual(log, []);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("SessionManager: a remote session's task pids never select or signal a process on this worker", { skip: process.platform === "win32" }, async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-compute-pid-"));
    // A process of this worker whose pid the remote runtime reports as its own shell, started before the reported start.
    const local = spawn("sleep", ["60"], { stdio: "ignore" });
    let ended = null;
    local.once("exit", (code, signal) => { ended = signal ?? code; });
    // A killed child stays a zombie until this process reaps it: wait for its exit event, not only for its pid.
    const alive = async () => { await new Promise((resolve) => setTimeout(resolve, 300)); return ended === null; };
    try {
        const cancels = [];
        let listed = true;
        const remoteSession = (sessionId) => ({
            sessionId,
            on() { return () => {}; },
            rpc: { tasks: {
                async list() {
                    return { tasks: listed ? [{ id: "remote-shell", type: "shell", status: "running", pid: local.pid,
                        startedAt: new Date(Date.now() + 3_600_000).toISOString() }] : [] };
                },
                // As CLI 1.0.83 answers after an abort: not cancelled, which is when a local host kills the process.
                async cancel({ id }) { cancels.push(id); listed = false; return { cancelled: false }; },
            } },
            async disconnect() {},
            async destroy() {},
        });
        const remoteClient = {
            async createSession(cfg) { return remoteSession(cfg.sessionId); },
            async resumeSession(id) { return remoteSession(id); },
        };
        const manager = new SessionManager(undefined, null,
            { provider: { type: "openai", baseUrl: "https://models.example.test/v1", apiKey: "sk-secret-value" } }, tmpDir);
        manager.setFactStore({
            storeFact: async () => ({ stored: true }),
            readFacts: async () => [],
            deleteFact: async () => ({ deleted: true }),
        });
        manager.setComputeRegistry(new ComputeRegistry({
            targets: [sampleTarget()],
            providers: [{ kind: "provider-alpha", supportedStatePolicies: ["store-owned"] }],
        }));
        manager.bindRemoteRuntime("s-pid", { client: remoteClient }, { targetId: "target-remote-1", resume: true });
        await manager.getOrCreate("s-pid", REMOTE_TARGET, { turnIndex: 0 });

        // Teardown cancel: the cancel reaches the remote runtime, and nothing on this worker is signalled.
        await manager.invalidateWarmSession("s-pid");
        assert.deepEqual(cancels, ["remote-shell"]);
        assert.equal(await alive(), true, "a remote task pid must never kill a process of this worker");

        // Shutdown: a remote session's shells are never killed here.
        listed = true;
        await manager.getOrCreate("s-pid", { computeTarget: { targetId: "target-remote-1" } }, { turnIndex: 1 });
        await manager.shutdown();
        assert.equal(await alive(), true, "a worker shutdown must never kill a process a remote runtime names");
    } finally {
        local.kill("SIGKILL");
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("SessionManager: a worker shutdown does not wait for the shell list of a remote session", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-compute-shells-"));
    try {
        const manager = remoteManager(tmpDir);
        // A remote runtime that never answers its task list.
        const handle = (sessionId) => ({ ...remoteHandle(sessionId), rpc: { tasks: { list: () => new Promise(() => {}) } } });
        manager.bindRemoteRuntime("s-shells", { client: {
            async createSession(cfg) { return handle(cfg.sessionId); },
            async resumeSession(id) { return handle(id); },
        } }, { targetId: "target-remote-1", resume: false });
        await manager.getOrCreate("s-shells", REMOTE_TARGET, { turnIndex: 0 });
        const stopped = await Promise.race([manager.shutdown().then(() => true), new Promise((resolve) => setTimeout(() => resolve(false), 2_000))]);
        assert.equal(stopped, true, "a hung remote task list does not delay the stop");
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("PilotSwarmWorker: start() fails closed before duroxide starts on a missing compute provider or one without openStoreOwned", async () => {
    const worker = new PilotSwarmWorker({
        store: "sqlite::memory:",
        computeTargets: [sampleTarget()],
    });
    let calls = 0;
    worker._createProvider = async () => { calls += 1; throw new Error("store unavailable"); };
    await assert.rejects(() => worker.start(), /unregistered provider kind provider-alpha/);

    // After a failed start(), the worker is not stuck in _starting and can still accept provider registration.
    worker.registerComputeProvider({
        kind: "provider-alpha",
        supportedStatePolicies: ["store-owned"],
    });
    // Duplicate registration is still refused.
    assert.throws(
        () => worker.registerComputeProvider({ kind: "provider-alpha", supportedStatePolicies: ["store-owned"] }),
        ComputeTargetError,
    );
    // A store-owned target is served only by a provider that implements openStoreOwned.
    await assert.rejects(
        () => worker.start(),
        (err) => err instanceof ComputeTargetError
            && /compute provider provider-alpha declares statePolicy store-owned but does not implement openStoreOwned\(request\)/.test(err.message),
    );
    assert.equal(calls, 0, "nothing starts after either refusal");
});

test("PilotSwarmWorker: a store-owned target starts only with valid storeOwned settings and a session store that keeps opaque archives", async () => {
    const startWith = async (options) => {
        const worker = new PilotSwarmWorker({
            store: "sqlite::memory:",
            computeProviders: [{ kind: "provider-alpha", supportedStatePolicies: ["store-owned"], async openStoreOwned() { throw new Error("not opened here"); } }],
            ...options,
        });
        let calls = 0;
        worker._createProvider = async () => { calls += 1; throw new Error("store unavailable"); };
        try {
            await worker.start();
            return { error: null, calls };
        } catch (error) {
            return { error, calls };
        }
    };
    const badSettings = await startWith({ computeTargets: [sampleTarget({ storeOwned: { maxArchiveBytes: 0 } })] });
    assert.match(badSettings.error?.message ?? "", /^STORE_OWNED_INVALID: storeOwned\.maxArchiveBytes must be an integer/);
    assert.equal(badSettings.calls, 0);
    const noArchives = await startWith({
        computeTargets: [sampleTarget()],
        sessionStore: {
            async dehydrate() {}, async hydrate() {}, async checkpoint() {}, async getSnapshotSizeBytes() { return undefined; },
            async exists() { return false; }, async delete() {}, async deleteAllEpochs() {},
        },
    });
    assert.ok(noArchives.error instanceof ComputeTargetError, String(noArchives.error));
    assert.match(noArchives.error.message, /compute target target-remote-1 uses statePolicy store-owned, which needs a session store that keeps opaque archives/);
    assert.equal(noArchives.calls, 0);
    // With all three, the start goes on past the compute check.
    const served = await startWith({ computeTargets: [sampleTarget({ storeOwned: { maxArchiveBytes: 4096 } })] });
    assert.match(served.error?.message ?? "", /store unavailable/);
    assert.equal(served.calls, 1);
});

test("PilotSwarmWorker: a disabled compute target passes the start check and the registry is sealed", async () => {
    const worker = new PilotSwarmWorker({
        store: "sqlite::memory:",
        computeTargets: [sampleTarget({ enabled: false })],
        computeProviders: [{ kind: "provider-alpha", supportedStatePolicies: ["store-owned"] }],
    });
    let calls = 0;
    worker._createProvider = async () => { calls += 1; throw new Error("store unavailable"); };
    await assert.rejects(() => worker.start(), /store unavailable/);
    assert.equal(calls, 1, "the start went on past the compute check");
    assert.throws(
        () => worker.registerComputeProvider({ kind: "provider-beta", supportedStatePolicies: ["store-owned"] }),
        (err) => err instanceof ComputeTargetError && /sealed/.test(err.message),
    );
});

test("runTurn: a session whose compute target is not an enabled target of this worker is refused for good; a worker with no targets refuses for a retry", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-compute-gate-"));
    const runTurnOn = (registry) => {
        const manager = new SessionManager(undefined, null, {}, tmpDir);
        if (registry) manager.setComputeRegistry(registry);
        const handlers = new Map();
        registerActivities({ registerActivity: (name, fn) => handlers.set(name, fn) }, manager, null, undefined, null);
        const ctx = { traceInfo() {}, traceWarn() {}, isCancelled: () => false };
        return {
            manager,
            run: (targetId) => handlers.get("runTurn")(ctx, { sessionId: "s-gate", prompt: "hello", config: { computeTarget: { targetId } } }),
        };
    };
    try {
        const registry = new ComputeRegistry({
            targets: [sampleTarget({ enabled: false })],
            providers: [{ kind: "provider-alpha", supportedStatePolicies: ["store-owned"] }],
        });
        const withTargets = runTurnOn(registry);
        for (const targetId of ["target-remote-1", "target-unknown"]) {
            const result = await withTargets.run(targetId);
            assert.equal(result.type, "error");
            assert.equal(result.retryable, false);
            assert.match(result.message, new RegExp(`COMPUTE_TARGET_INVALID: compute target ${targetId} is not an enabled compute target of this worker`));
        }
        // The session manager refuses with the same words.
        await assert.rejects(
            () => withTargets.manager.getOrCreate("s-gate", { computeTarget: { targetId: "target-unknown" } }, { turnIndex: 0 }),
            (err) => err instanceof ComputeTargetError && /target-unknown is not an enabled compute target/.test(err.message),
        );

        await assert.rejects(
            () => runTurnOn(null).run("target-remote-1"),
            (err) => isRemoteRuntimeError(err) && err.code === "REMOTE_RUNTIME_UNAVAILABLE" && err.terminal === false,
        );
        assert.equal(fs.existsSync(path.join(tmpDir, "s-gate")), false, "nothing local was made for the session");
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("PilotSwarmWorker: a start that fails after validation can be retried, and concurrent starts share one outcome", async () => {
    const worker = new PilotSwarmWorker({ store: "sqlite::memory:" });
    // The first step start() awaits: a failure there leaves nothing started.
    let calls = 0;
    worker._createProvider = async () => { calls += 1; throw new Error(`store unavailable (${calls})`); };
    await assert.rejects(() => worker.start(), /store unavailable \(1\)/);
    await assert.rejects(() => worker.start(), /store unavailable \(2\)/, "a retried start runs again");
    assert.equal(worker.isStarted, false);

    let open;
    const gate = new Promise((resolve) => { open = resolve; });
    worker._createProvider = async () => { calls += 1; await gate; throw new Error("store unavailable (shared)"); };
    const first = worker.start();
    const second = worker.start();
    assert.equal(second, first, "a concurrent start gets the start in progress");
    assert.throws(
        () => worker.registerComputeProvider({ kind: "provider-alpha", supportedStatePolicies: ["store-owned"] }),
        (err) => err instanceof ComputeTargetError && /must be called before start\(\)/.test(err.message),
    );
    open();
    await assert.rejects(first, /store unavailable \(shared\)/);
    assert.equal(calls, 3, "the shared start ran its body once");
});

test("PilotSwarmWorker: after stop() disposes its compute providers the worker does not start again; a worker without them does", async () => {
    let disposed = 0;
    const worker = new PilotSwarmWorker({
        store: "sqlite::memory:",
        computeTargets: [sampleTarget({ enabled: false })],
        computeProviders: [{ kind: "provider-alpha", supportedStatePolicies: ["store-owned"], async dispose() { disposed += 1; } }],
    });
    let calls = 0;
    worker._createProvider = async () => { calls += 1; throw new Error("store unavailable"); };
    await worker.stop();
    assert.equal(disposed, 1);
    await assert.rejects(
        () => worker.start(),
        (err) => err instanceof ComputeTargetError && /compute providers were disposed by stop\(\); create a new worker to start again/.test(err.message),
    );
    assert.equal(calls, 0, "refused before anything starts");

    const plain = new PilotSwarmWorker({ store: "sqlite::memory:" });
    plain._createProvider = async () => { calls += 1; throw new Error("store unavailable"); };
    await plain.stop();
    await assert.rejects(() => plain.start(), /store unavailable/);
    assert.equal(calls, 1, "a worker without compute providers starts again after stop()");
});

test("PilotSwarmWorker: a start whose runtime fails to start keeps its compute providers and can be retried; stop() disposes them", async () => {
    let disposed = 0;
    const worker = new PilotSwarmWorker({
        store: "sqlite::memory:",
        computeTargets: [sampleTarget({ enabled: false })],
        computeProviders: [{ kind: "provider-alpha", supportedStatePolicies: ["store-owned"], async dispose() { disposed += 1; } }],
    });
    // The runtime-start step, after the compute check and the stores: the runtime refuses its first start.
    let starts = 0;
    const runtime = {
        async start() { starts += 1; if (starts === 1) throw new Error("runtime start failed"); },
        async shutdown() {},
    };
    worker._buildRuntime = async function () { this.runtime = runtime; };
    await assert.rejects(() => worker.start(), /runtime start failed/);
    assert.equal(worker.isStarted, false);
    assert.equal(disposed, 0, "the failed start's cleanup keeps the compute providers");

    await worker.start();
    assert.equal(worker.isStarted, true, "the retried start succeeds");
    assert.equal(starts, 2);
    assert.equal(disposed, 0);

    await worker.stop();
    assert.equal(disposed, 1, "a caller's stop() disposes them");
    await assert.rejects(
        () => worker.start(),
        (err) => err instanceof ComputeTargetError && /compute providers were disposed by stop\(\)/.test(err.message),
    );
});

test("PilotSwarmWorker: repeated and overlapping stop() calls dispose the compute providers once", async () => {
    let disposed = 0;
    let finishDispose;
    const disposeGate = new Promise((resolve) => { finishDispose = resolve; });
    const worker = new PilotSwarmWorker({
        store: "sqlite::memory:",
        computeTargets: [sampleTarget({ enabled: false })],
        computeProviders: [{ kind: "provider-alpha", supportedStatePolicies: ["store-owned"], async dispose() { disposed += 1; await disposeGate; } }],
    });
    worker._buildRuntime = async function () { this.runtime = { async start() {}, async shutdown() {} }; };
    await worker.start();

    let firstDone = false;
    const first = worker.stop().then(() => { firstDone = true; });
    const second = worker.stop();
    for (let i = 0; i < 20 && disposed === 0; i++) await new Promise((r) => setTimeout(r, 5));
    assert.equal(disposed, 1, "the first stop is disposing");
    let secondDone = false;
    second.then(() => { secondDone = true; });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(firstDone || secondDone, false, "an overlapping stop waits for the disposal in progress");
    finishDispose();
    await Promise.all([first, second]);
    assert.equal(disposed, 1, "overlapping stops dispose once");

    await worker.stop();
    await worker.stop();
    assert.equal(disposed, 1, "later stops dispose nothing again");
});

test("destroySession: a provider is told only about a deleted session, with the target its stored creation config names", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-compute-del-"));
    try {
        const releases = [];
        const registry = new ComputeRegistry({
            targets: [sampleTarget({ enabled: false })],
            providers: [{ kind: "provider-alpha", supportedStatePolicies: ["store-owned"], async releaseSession(req) { releases.push(req); } }],
        });
        const remote = { computeTarget: { targetId: "target-remote-1" } };
        // Only durable state: no session config is in this worker's memory.
        const rows = new Map([
            ["s-completed", { row: { sessionId: "s-completed", deletedAt: null }, config: remote }],
            ["s-deleted", { row: { sessionId: "s-deleted", deletedAt: new Date() }, config: remote }],
            ["s-gone", { row: null, config: remote }],
            ["s-local-deleted", { row: { sessionId: "s-local-deleted", deletedAt: new Date() }, config: { model: "m" } }],
        ]);
        const catalog = {
            async getSession(id) { return rows.get(id)?.row ?? null; },
            async getSessionCreationConfig(id) { return rows.get(id)?.config ?? null; },
            async recordEvents() {},
        };
        const manager = new SessionManager(undefined, null, {}, tmpDir);
        manager.setComputeRegistry(registry);
        const handlers = new Map();
        registerActivities({ registerActivity: (name, fn) => handlers.set(name, fn) }, manager, null, undefined, catalog);
        const destroy = (sessionId) => handlers.get("destroySession")({ traceInfo() {} }, { sessionId });

        // Completion, cancellation and failure destroy a live session: nothing is released.
        await destroy("s-completed");
        await destroy("s-local-deleted");
        assert.deepEqual(releases, []);
        await destroy("s-deleted");
        await destroy("s-gone");
        assert.deepEqual(releases, [
            { sessionId: "s-deleted", targetId: "target-remote-1", reason: "deleted" },
            { sessionId: "s-gone", targetId: "target-remote-1", reason: "deleted" },
        ]);

        // A worker without compute providers reads nothing and releases nothing.
        const plain = new SessionManager(undefined, null, {}, tmpDir);
        const plainHandlers = new Map();
        let reads = 0;
        registerActivities({ registerActivity: (name, fn) => plainHandlers.set(name, fn) }, plain, null, undefined,
            { async getSession() { reads += 1; return null; }, async getSessionCreationConfig() { reads += 1; return remote; } });
        await plainHandlers.get("destroySession")({ traceInfo() {} }, { sessionId: "s-deleted" });
        assert.equal(reads, 0);

        // worker.destroySession follows the same rule.
        releases.length = 0;
        const worker = new PilotSwarmWorker({
            store: "sqlite::memory:",
            computeTargets: [sampleTarget({ enabled: false })],
            computeProviders: [{ kind: "provider-alpha", supportedStatePolicies: ["store-owned"], async releaseSession(req) { releases.push(req); } }],
        });
        worker._catalog = catalog;
        await worker.destroySession("s-completed");
        assert.deepEqual(releases, []);
        await worker.destroySession("s-deleted");
        assert.deepEqual(releases, [{ sessionId: "s-deleted", targetId: "target-remote-1", reason: "deleted" }]);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("fast-path deletes: delete_agent, manage_agent_session and a retired session's delete tell the provider of a deleted session's compute target", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-compute-fast-del-"));
    const owner = { provider: "test", subject: "alice" };
    const remote = { computeTarget: REMOTE_TARGET.computeTarget };
    const row = (sessionId, parentSessionId, state) => ({ sessionId, owner, isSystem: false, parentSessionId, state, deletedAt: null });
    const rows = new Map([
        ["s-parent", row("s-parent", null, "running")],
        ["child-done", row("child-done", "s-parent", "completed")],
        ["child-local", row("child-local", "s-parent", "completed")],
        ["s-done", row("s-done", null, "completed")],
        ["s-retired", row("s-retired", null, "running")],
    ]);
    const configs = new Map([["s-parent", remote], ["child-done", remote], ["child-local", { model: "m" }], ["s-done", remote], ["s-retired", remote]]);
    let reads = 0;
    const catalog = {
        async getSession(id) { reads += 1; return rows.get(id) ?? null; },
        async getSessionCreationConfig(id) { reads += 1; return configs.get(id) ?? null; },
        async getChildOutcome() { return null; },
        async recordEvents() {},
        async updateSession() {},
        async upsertSessionMetricSummary() {},
    };
    const deleted = [];
    const methods = ["start", "stop", "listSessions", "_getSessionInfo", "_getDuroxideClient", "deleteSession"];
    const saved = Object.fromEntries(methods.map((name) => [name, PilotSwarmClient.prototype[name]]));
    Object.assign(PilotSwarmClient.prototype, {
        async start() {
            this.duroxideClient = {
                async getInstanceInfo(id) { return id === "session-s-retired" ? { orchestrationVersion: "1.0.0" } : null; },
                async enqueueEvent() { throw new Error("no command is queued in this test"); },
            };
        },
        async stop() {},
        async listSessions() { return [...rows.values()].filter((entry) => entry.parentSessionId === "s-parent"); },
        async _getSessionInfo(id) { return { status: rows.get(id)?.state }; },
        _getDuroxideClient() { return this.duroxideClient; },
        async deleteSession(id) { deleted.push(id); rows.get(id).deletedAt = new Date(); },
    });
    try {
        const releases = [];
        const log = [];
        const provider = storeOwnedProvider(log);
        provider.releaseSession = async (req) => { releases.push(req); };
        const { manager, handlers, ctx, run } = storeOwnedTurns(tmpDir, provider, { catalog, storeUrl: "sqlite::memory:" });
        const answers = [];
        manager.getOrCreate = async () => ({
            async runTurn(_prompt, opts) {
                const bridge = opts.controlToolBridge;
                answers.push(await bridge.deleteAgent({ agent_id: "child-done" }), await bridge.manageAgentSession({ session_id: "s-done", action: "delete" }),
                    await bridge.deleteAgent({ agent_id: "child-local" }));
                throw new Error("the test ends the turn here");
            },
        });
        await assert.rejects(run("s-parent", 0, { config: { ...remote } }), /the test ends the turn here/);
        assert.match(answers[0], /Sub-agent session-child-done has been deleted/);
        assert.match(answers[1], /was already completed and has been deleted/);
        assert.match(answers[2], /Sub-agent session-child-local has been deleted/);

        // The delete command for a session whose orchestration is retired deletes it directly too.
        await handlers.get("sendCommandToSession")(ctx, { sessionId: "s-retired", command: { cmd: "delete" } });
        assert.deepEqual(deleted, ["child-done", "s-done", "child-local", "s-retired"]);
        assert.deepEqual(releases, ["child-done", "s-done", "s-retired"].map((sessionId) => ({ sessionId, targetId: "target-remote-1", reason: "deleted" })),
            "the provider of each deleted session's target is told; a session with no target tells none");

        // A worker without compute providers reads nothing for it, as before.
        const plain = new SessionManager(undefined, null, {}, tmpDir);
        const plainHandlers = new Map();
        registerActivities({ registerActivity: (name, fn) => plainHandlers.set(name, fn) }, plain, null, undefined, catalog, undefined, "sqlite::memory:");
        rows.set("s-retired", row("s-retired", null, "running"));
        reads = 0;
        await plainHandlers.get("sendCommandToSession")(ctx, { sessionId: "s-retired", command: { cmd: "delete" } });
        assert.equal(deleted.at(-1), "s-retired");
        assert.equal(reads, 0);
        assert.equal(releases.length, 3);
    } finally {
        Object.assign(PilotSwarmClient.prototype, saved);
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("captureSpawnToolsV1: a parent on a compute target is refused before any folder, store or snapshot work", async () => {
    const calls = [];
    const remote = { computeTarget: { targetId: "target-remote-1" } };
    const fakeManager = {
        async captureSpawnTools(_parent, _child, _grant, _tools, _agent, _legacy, prepareParent) {
            calls.push("capture");
            await prepareParent?.();
            return {};
        },
        getSessionStateDir() { calls.push("state dir"); return os.tmpdir(); },
        getWorkspaceProvider() { calls.push("workspace provider"); return null; },
    };
    const catalog = {
        async getSession(id) { return { sessionId: id, deletedAt: null, currentIteration: 2, transcriptEpoch: 0, owner: null, isSystem: false }; },
        async getSessionCreationConfig() { return remote; },
    };
    const sessionStore = { async exists() { calls.push("session store"); return false; } };
    const handlers = new Map();
    registerActivities({ registerActivity: (name, fn) => handlers.set(name, fn) }, fakeManager, sessionStore, undefined, catalog);
    const capture = handlers.get("captureSpawnToolsV1");
    const ctx = { traceInfo() {} };
    const refused = (err) => err instanceof ComputeTargetError && /capturing the tools of a session on a compute target is not supported/.test(err.message);

    // The orchestration passes the parent's config: refused at once.
    await assert.rejects(capture(ctx, { parentSessionId: "p-remote", parentConfig: remote, childConfig: {}, agent: null }), refused);
    assert.deepEqual(calls, []);
    // An older capture without it: the config read from the catalog is checked before anything local.
    await assert.rejects(capture(ctx, { parentSessionId: "p-remote", childConfig: {}, agent: null }), refused);
    assert.deepEqual(calls, ["capture"]);
});

test("checkWorkspace: a session on a compute target is refused before the workspace provider is called", async () => {
    const calls = [];
    const configs = new Map([["s-remote", { computeTarget: { targetId: "target-remote-1" } }], ["s-local", { model: "m" }], ["s-null", { computeTarget: null }]]);
    const fakeManager = {
        getWorkspaceProvider() { calls.push("workspace provider"); return null; },
        async settleCheckAttaches() {},
        getWorkspaceAttach() { return null; },
    };
    const catalog = {
        async getSession(id) { return { sessionId: id, rootSessionId: id }; },
        async getSessionCreationConfig(id) { return configs.get(id) ?? null; },
    };
    const handlers = new Map();
    registerActivities({ registerActivity: (name, fn) => handlers.set(name, fn) }, fakeManager, null, undefined, catalog);
    const check = (sessionId) => handlers.get("checkWorkspace")({ traceInfo() {} },
        { sessionId, workspace: { schema: 1, root: "git", folder: "repo" }, revision: 1, turnIndex: 0 });

    const refused = await check("s-remote");
    assert.deepEqual(refused, { ok: false, code: "COMPUTE_TARGET_INVALID", message: "this session runs on a compute target and cannot take a local session workspace" });
    assert.deepEqual(calls, []);
    // A session without a target, or whose config holds null for it, is checked as before.
    await check("s-local");
    assert.deepEqual(calls, ["workspace provider"]);
    await check("s-null");
    assert.deepEqual(calls, ["workspace provider", "workspace provider"]);
});

test("checkWorkspace: a placement that cannot be read is refused on a worker with compute targets; a worker without them goes on as before", async () => {
    const check = async (registry, catalog) => {
        const calls = [];
        const fakeManager = {
            getWorkspaceProvider() { calls.push("workspace provider"); return null; },
            async settleCheckAttaches() {},
            getWorkspaceAttach() { return null; },
            getComputeRegistry() { return registry; },
        };
        const handlers = new Map();
        registerActivities({ registerActivity: (name, fn) => handlers.set(name, fn) }, fakeManager, null, undefined, catalog);
        const result = await handlers.get("checkWorkspace")({ traceInfo() {} },
            { sessionId: "s-unknown", workspace: { schema: 1, root: "git", folder: "repo" }, revision: 1, turnIndex: 0 });
        return { result, calls };
    };
    const registry = new ComputeRegistry({ targets: [sampleTarget({ enabled: false })] });
    const configUnreadable = {
        async getSession(id) { return { sessionId: id, rootSessionId: id }; },
        async getSessionCreationConfig() { throw new Error("database unavailable"); },
    };

    const refused = await check(registry, configUnreadable);
    assert.deepEqual(refused.result, {
        ok: false, code: "WORKSPACE_ATTACH_FAILED", message: "the session's placement could not be read, so no workspace was attached; try again",
    });
    assert.deepEqual(refused.calls, [], "the workspace provider is not called");

    // A worker without compute targets or providers checks the workspace, as it did before.
    assert.deepEqual((await check(null, configUnreadable)).calls, ["workspace provider"]);
    // A placement that was read and names no target goes on when only the row cannot be read, as before.
    const rowUnreadable = {
        async getSession() { throw new Error("database unavailable"); },
        async getSessionCreationConfig() { return { model: "m" }; },
    };
    assert.deepEqual((await check(registry, rowUnreadable)).calls, ["workspace provider"]);
});

/** A native session handle on a remote runtime, with no task or tool RPCs. */
function remoteHandle(sessionId, log = [], tag = "remote") {
    return {
        sessionId,
        on() { return () => {}; },
        async disconnect() { log.push(`disconnect:${tag}`); },
        async destroy() {},
    };
}

test("remote tool policy: every Workflow tool a session can be declared, and spawn_workflow, is excluded for a remote session", () => {
    const names = (opts) => new Set(ManagedSession.subAgentToolDefs(opts).map((tool) => tool.name));
    const none = names({ workflowContext: "none" });
    const workflowTools = [...names({ workflowMilestone: true, workflowAgentChild: true, workflowOnDemand: true })].filter((name) => !none.has(name));
    assert.ok(workflowTools.length >= 8, workflowTools.join(", "));
    for (const name of [...workflowTools, "spawn_workflow"]) {
        assert.equal(REMOTE_TOOL_POLICY.get(name), "exclude", name);
        assert.ok(REMOTE_WORKFLOW_TOOLS.includes(name), name);
    }
    const workspaceTools = ManagedSession.systemToolDefs({ workspaceTools: true }).map((tool) => tool.name)
        .filter((name) => !ManagedSession.systemToolDefs().some((tool) => tool.name === name));
    assert.deepEqual(workspaceTools.sort(), ["get_session_workspace", "load_agent", "set_session_workspace"]);
    for (const name of workspaceTools) assert.equal(REMOTE_TOOL_POLICY.get(name), "exclude", name);
    assert.deepEqual(REMOTE_TOOL_POLICY.get("write_artifact"), ["fromFile"]);
    assert.deepEqual(REMOTE_TOOL_POLICY.get("read_artifact"), ["toFile"]);
    assert.deepEqual(REMOTE_TOOL_POLICY.get("load_skill"), ["path", "unload"]);
});

test("remote tool policy: a remote session is declared each tool without the arguments it refuses, on a copy; other tools are the same objects", () => {
    const artifactTools = createArtifactTools({ blobStore: {} });
    const shared = (name) => artifactTools.find((tool) => tool.name === name);
    const sharedSchemas = JSON.stringify(artifactTools.map((tool) => tool.parameters));
    const stub = (name, properties, required) => ({ name, parameters: { type: "object", properties, ...(required ? { required } : {}) }, handler: async () => "ran" });
    const opaque = { name: "write_artifact", parameters: { parse() {} }, handler: async () => "ran" };
    const declared = remoteSessionTools([
        ...artifactTools,
        stub("load_skill", { name: { type: "string" }, path: { type: "string" }, unload: { type: "boolean" } }, ["name", "path"]),
        stub("set_session_workspace", { workspace: { type: "object" } }),
    ]);
    const tool = (name) => declared.find((entry) => entry.name === name);

    assert.equal(tool("write_artifact").parameters.properties.fromFile, undefined);
    assert.equal(tool("read_artifact").parameters.properties.toFile, undefined);
    assert.deepEqual(Object.keys(tool("write_artifact").parameters.properties), Object.keys(shared("write_artifact").parameters.properties).filter((arg) => arg !== "fromFile"));
    assert.deepEqual(Object.keys(tool("read_artifact").parameters.properties), Object.keys(shared("read_artifact").parameters.properties).filter((arg) => arg !== "toFile"));
    assert.deepEqual(tool("read_artifact").parameters.required, shared("read_artifact").parameters.required);
    assert.deepEqual(tool("load_skill").parameters, { type: "object", properties: { name: { type: "string" } }, required: ["name"] });
    assert.equal(tool("set_session_workspace"), undefined);
    // A tool the policy does not limit is the same object; the shared declarations keep their file arguments.
    assert.equal(tool("list_artifacts").parameters, shared("list_artifacts").parameters);
    assert.ok(shared("write_artifact").parameters.properties.fromFile);
    assert.ok(shared("read_artifact").parameters.properties.toFile);
    assert.equal(JSON.stringify(artifactTools.map((entry) => entry.parameters)), sharedSchemas);
    // A schema that is not JSON schema is declared as it is; the handler still refuses the argument.
    assert.equal(remoteSessionTools([opaque])[0].parameters, opaque.parameters);
});

test("withRemoteFilesNote: a remote session's prompt says files go to artifacts inline, after the base instructions; any other prompt is unchanged", () => {
    const customize = { mode: "customize", sections: { custom_instructions: { action: "replace", content: "BASE" }, last_instructions: { action: "replace", content: "LAST" } } };
    for (const message of [customize, { content: "BASE" }, undefined]) assert.equal(withRemoteFilesNote(message, false), message);
    const remote = withRemoteFilesNote(customize, true);
    assert.equal(remote.sections.custom_instructions.content, `BASE\n\n${REMOTE_FILES_NOTE}`);
    assert.deepEqual(remote.sections.last_instructions, customize.sections.last_instructions);
    assert.equal(customize.sections.custom_instructions.content, "BASE", "the message given is not changed");
    assert.deepEqual(withRemoteFilesNote(remote, false), remote);
    assert.equal(withRemoteFilesNote({ content: "BASE" }, true).content, `BASE\n\n${REMOTE_FILES_NOTE}`);
    assert.deepEqual(withRemoteFilesNote(undefined, true), { content: REMOTE_FILES_NOTE });
    assert.deepEqual(withRemoteFilesNote({ mode: "customize", sections: {} }, true).sections.custom_instructions, { action: "append", content: REMOTE_FILES_NOTE });
    assert.match(REMOTE_FILES_NOTE, /inline/);
    assert.match(REMOTE_FILES_NOTE, /`fromFile` and `toFile` are not available/);
});

test("SessionManager: a remote session is declared no workspace, load_agent or Workflow tool, and its handlers never read or write a worker file", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-compute-tools-"));
    try {
        const store = [];
        const blobStore = {
            async uploadArtifactFromFile(sessionId, filename) { store.push("uploadArtifactFromFile"); return { filename, sha256: "s", sizeBytes: 1 }; },
            async uploadArtifact(sessionId, filename) { store.push("uploadArtifact"); return { filename, sha256: "s", sizeBytes: 5 }; },
            async downloadArtifact(sessionId, filename) {
                store.push("downloadArtifact");
                return { filename, body: Buffer.from("remote bytes"), contentType: "text/plain", sizeBytes: 12, isBinary: false, sha256: "s" };
            },
        };
        const artifactTools = createArtifactTools({ blobStore });
        const manager = remoteManager(tmpDir);
        manager.setToolRegistry(new Map(artifactTools.map((tool) => [tool.name, tool])), { staticNames: new Set(artifactTools.map((tool) => tool.name)) });
        const created = [];
        const client = {
            async createSession(cfg) { created.push(cfg); return remoteHandle(cfg.sessionId); },
            async resumeSession() { throw new Error("unexpected resume"); },
        };
        manager.bindRemoteRuntime("s-tools", { client }, { targetId: "target-remote-1", resume: false });
        // No default folders (null), and set_session_workspace among its tools: either declares the workspace tools to a local session.
        const managed = await manager.getOrCreate("s-tools", {
            ...REMOTE_TARGET,
            workspaceDefaults: null,
            toolNames: ["write_artifact", "read_artifact", "list_artifacts", "set_session_workspace"],
        }, { turnIndex: 0 });

        const declared = created[0].tools.map((tool) => tool.name);
        for (const name of ["set_session_workspace", "get_session_workspace", "load_agent", ...REMOTE_WORKFLOW_TOOLS]) {
            assert.equal(declared.includes(name), false, `${name} is declared to a remote runtime`);
        }
        for (const name of ["write_artifact", "read_artifact", "list_artifacts", "load_skill", "spawn_agent", "wait"]) assert.ok(declared.includes(name), name);
        assert.equal(created[0].tools.find((tool) => tool.name === "load_skill").parameters.properties.path, undefined);
        assert.equal(created[0].tools.find((tool) => tool.name === "spawn_agent").parameters.properties.workspace, undefined);
        // Declared without their file arguments, and told so in the prompt.
        assert.equal(created[0].tools.find((tool) => tool.name === "write_artifact").parameters.properties.fromFile, undefined);
        assert.equal(created[0].tools.find((tool) => tool.name === "read_artifact").parameters.properties.toFile, undefined);
        assert.ok(created[0].tools.find((tool) => tool.name === "write_artifact").parameters.properties.content);
        assert.ok(created[0].systemMessage.sections.custom_instructions.content.endsWith(REMOTE_FILES_NOTE));
        assert.equal(JSON.stringify(created[0].systemMessage).split("## This session runs on a remote host").length, 2, "the note once");
        const config = manager.sessionConfigs.get("s-tools");
        assert.equal(config.workspaceDefaults, undefined);
        assert.equal(config.workspaceToolsBlocked, true);
        assert.equal(config.workspaceTools, undefined);
        assert.equal(config.workflowContext, "none");

        const source = path.join(tmpDir, "worker.env");
        fs.writeFileSync(source, "TOKEN=worker-only");
        const target = path.join(tmpDir, "worker-file.txt");
        fs.writeFileSync(target, "original");
        const context = { durableSessionId: "s-tools" };
        const refusedArg = (tool, arg) => `Error: ${tool} does not take ${arg} in a session on a compute target: `
            + "no tool call of a remote runtime may name a path on this worker.";
        const bridgeCalls = [];
        const bridge = {
            async spawnWorkflow() { bridgeCalls.push("spawnWorkflow"); return "started"; },
            async workflowDefinition() { bridgeCalls.push("workflowDefinition"); return "started"; },
        };
        // The handlers the native session was created with, and the ones registered for each turn, refuse alike.
        const turnHandlers = managed.buildToolHandlers({ pendingActions: [], queuedActions: [], session: null, waitThreshold: 30 }, { controlToolBridge: bridge });
        for (const handlers of [created[0].tools, turnHandlers]) {
            const handler = (name) => handlers.find((tool) => tool.name === name).handler;
            assert.equal(await handler("write_artifact")({ fromFile: source, filename: "copy.env" }, context), refusedArg("write_artifact", "fromFile"));
            assert.equal(await handler("read_artifact")({ sessionId: "s-tools", filename: "report.md", toFile: target }, context), refusedArg("read_artifact", "toFile"));
            // A write of inline content still reaches the store.
            assert.equal(JSON.parse(await handler("write_artifact")({ filename: "note.md", content: "hello" }, context)).success, true);
        }
        const handler = (name) => turnHandlers.find((tool) => tool.name === name).handler;
        assert.equal(await handler("load_skill")({ path: source }), refusedArg("load_skill", "path"));
        assert.equal(await handler("spawn_workflow")({ yaml: "name: w", start: true }), `Error: ${REMOTE_WORKFLOW_REFUSAL}`);
        assert.equal(await handler("workflow_definition")({ operation: "start", name: "w" }), `Error: ${REMOTE_WORKFLOW_REFUSAL}`);
        assert.equal(turnHandlers.some((tool) => tool.name === "set_session_workspace"), false);
        assert.deepEqual(bridgeCalls, []);
        assert.deepEqual(store, ["uploadArtifact", "uploadArtifact"], "only the inline writes reached the store");
        assert.equal(fs.readFileSync(target, "utf8"), "original");

        // A session without a compute target, on the same worker: declared the file arguments, with no remote note in its prompt.
        const local = [];
        manager.ensureClient = async () => ({
            async createSession(cfg) {
                local.push(cfg);
                fs.mkdirSync(path.join(tmpDir, cfg.sessionId), { recursive: true });
                return { sessionId: cfg.sessionId, on() { return () => {}; }, async disconnect() {}, rpc: { tasks: { list: async () => ({ tasks: [] }) } } };
            },
            async resumeSession() { throw new Error("unexpected resume"); },
            async deleteSession() {},
        });
        await manager.getOrCreate("s-local-tools", { workspaceDefaults: null, toolNames: ["write_artifact", "read_artifact", "list_artifacts"] }, { turnIndex: 0 });
        const localTool = (name) => local[0].tools.find((tool) => tool.name === name);
        assert.ok(localTool("write_artifact").parameters.properties.fromFile);
        assert.ok(localTool("read_artifact").parameters.properties.toFile);
        assert.ok(localTool("spawn_agent"));
        assert.equal(JSON.stringify(local[0].systemMessage).includes("This session runs on a remote host"), false);
        await manager.dropWarmSession("s-local-tools");
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("SessionManager: a session on a compute target delegates no tools, to a Workflow or a child, and its runtime's tool list is never read", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-compute-wf-"));
    try {
        const manager = remoteManager(tmpDir);
        let toolReads = 0;
        const handle = (sessionId) => ({
            ...remoteHandle(sessionId),
            rpc: { tools: {
                async initializeAndValidate() { toolReads += 1; },
                async getCurrentMetadata() { toolReads += 1; return { tools: [{ name: "bash" }] }; },
            } },
        });
        const client = { async createSession(cfg) { return handle(cfg.sessionId); }, async resumeSession(id) { return handle(id); } };
        const token = manager.bindRemoteRuntime("s-wf", { client }, { targetId: "target-remote-1", resume: false });
        await manager.getOrCreate("s-wf", REMOTE_TARGET, { turnIndex: 0 });
        const workflowRefused = (err) => err instanceof ComputeTargetError && err.message === `COMPUTE_TARGET_INVALID: ${REMOTE_WORKFLOW_REFUSAL}`;
        await assert.rejects(manager.captureWorkflowToolBinding("s-wf"), workflowRefused);
        await assert.rejects(manager.captureWorkflowWorkspace("s-wf"), workflowRefused);
        await assert.rejects(manager.captureWorkflowToolBinding("s-wf", true),
            (err) => err instanceof ComputeTargetError && /capturing the tools of a session on a compute target is not supported/.test(err.message));
        // With the turn's binding released, its config still names the target.
        await manager.releaseRemoteRuntime("s-wf", token);
        await assert.rejects(manager.captureWorkflowToolBinding("s-wf"), workflowRefused);
        assert.equal(toolReads, 0);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("runTurn: a session on a compute target starts and changes no Workflow through its turn's bridge", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-compute-wf-turn-"));
    try {
        const log = [];
        const { manager, run } = storeOwnedTurns(tmpDir, storeOwnedProvider(log));
        const captures = [];
        manager.captureWorkflowToolBinding = async () => { captures.push("binding"); return {}; };
        manager.captureWorkflowWorkspace = async () => { captures.push("workspace"); return {}; };
        const answers = [];
        manager.getOrCreate = async () => ({
            async runTurn(_prompt, opts) {
                const bridge = opts.controlToolBridge;
                answers.push(await bridge.spawnWorkflow({ yaml: "name: w", start: true }), await bridge.workflowDefinition({ operation: "start" }),
                    await bridge.updateWorkflow({ operation: "stop" }));
                throw new Error("the test ends the turn here");
            },
        });
        await assert.rejects(run("s-wf-turn", 0), /the test ends the turn here/);
        assert.deepEqual(answers, Array(3).fill(`Error: ${REMOTE_WORKFLOW_REFUSAL}`));
        assert.deepEqual(captures, []);
        assert.deepEqual(log, ["open", "invalidate:turn-failed", "close"], "the turn ended without a commit: its sandbox cache is dropped");
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("Workflow start: a session on a compute target starts none through the management client or the shared start, in the tool's words", async () => {
    // The Workflow store: anything but the lineage read fails the call, so a refused start read and wrote nothing there.
    const store = new Proxy({ readWorkflowLineage: async (id) => ({ sessionId: id, level: 0, hasWorkflow: false, agentRoot: null, deleted: false }) },
        { get: (target, name) => { if (name in target) return target[name]; throw new Error(`store.${String(name)} was used`); } });
    const configs = new Map([
        ["s-remote", { computeTarget: REMOTE_TARGET.computeTarget, workspaceDefaults: null }],
        ["s-local", { model: "m", workspaceDefaults: null }],
    ]);
    const catalog = {
        async getSession(id) { return { sessionId: id, owner: null, deletedAt: null, sessionKind: "agent" }; },
        async getSessionCreationConfig(id) { return configs.get(id) ?? null; },
        async getSessionEventsBefore() { return []; },
    };
    const host = { catalog, store, duroxideClient: {} };
    const refused = (err) => err.code === "WORKFLOW_COMMAND_INVALID" && err.message === REMOTE_WORKFLOW_REFUSAL;

    // The start every path shares: a person's, the session's own tool's and a spawn state's.
    const start = (ownerSessionId) => startSessionWorkflowDefinition(host, {
        ownerSessionId, definition: { name: "w" }, inputs: {}, actor: { kind: "system", name: "test" }, operationId: "op-1",
    });
    await assert.rejects(start("s-remote"), (err) => err instanceof WorkflowStoreError && refused(err));
    await assert.rejects(start("s-local"), /^Error: store\.\w+ was used$/, "a local session's start goes on");

    // A person's start through the management client (the Web API and MCP call it), also when the session's default folders were never captured.
    const mgmt = Object.assign(Object.create(PilotSwarmManagementClient.prototype), {
        _started: true, config: { store: "postgres://unused", workflowCommands: {} }, _catalog: catalog,
        _sessionForDefinitions: async () => host, getSessionWorkspace: async () => ({ workspace: null, revision: 0 }),
    });
    await assert.rejects(mgmt.startSessionWorkflowDefinition("s-remote", { name: "w", operationId: "op-2" }), (err) => refused(err) && err.status === 400);
    configs.set("s-remote", { computeTarget: REMOTE_TARGET.computeTarget });
    await assert.rejects(mgmt.startSessionWorkflowDefinition("s-remote", { name: "w", operationId: "op-3" }), refused);
    await assert.rejects(mgmt.startSessionWorkflowDefinition("s-local", { name: "w", operationId: "op-4" }), /^Error: store\.\w+ was used$/);
});

test("runTurn: spawn_agent of a session on a compute target creates a custom child there with the parent's ceiling and no capture; an owned lineage's named agent is refused up front", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-compute-spawn-turn-"));
    const created = [];
    const saved = {
        start: PilotSwarmClient.prototype.start, stop: PilotSwarmClient.prototype.stop,
        createSession: PilotSwarmClient.prototype.createSession, listSessions: PilotSwarmClient.prototype.listSessions,
    };
    PilotSwarmClient.prototype.start = async function () {};
    PilotSwarmClient.prototype.stop = async function () {};
    PilotSwarmClient.prototype.listSessions = async function () { return []; };
    PilotSwarmClient.prototype.createSession = async function (opts) {
        created.push(opts);
        return { sessionId: `child-${created.length}`, async send() {} };
    };
    try {
        // The current orchestration's turn: its spawn_agent composes the child's tools (tool composition).
        const userAgents = [{ name: "researcher", prompt: "You research.", tools: ["read_facts"] }];
        const { manager, run } = storeOwnedTurns(tmpDir, storeOwnedProvider([]), { storeUrl: "sqlite::memory:", activity: "runTurnV6", userAgents });
        let owner = null;
        // The parent's ceiling, which the owner's session holds.
        const ceiling = ["read_facts", "write_artifact"];
        manager.setSessionCatalog({
            async getSession(id) { return { sessionId: id, owner, isSystem: false, parentSessionId: null }; },
            async getSessionCreationConfig() { return { computeTarget: REMOTE_TARGET.computeTarget, toolCeiling: ceiling }; },
        });
        const captures = [];
        const captureBinding = manager.captureWorkflowToolBinding.bind(manager);
        manager.captureWorkflowToolBinding = async (...args) => { captures.push(args[0]); return captureBinding(...args); };
        const answers = [];
        let spawn = [];
        manager.getOrCreate = async () => ({
            async runTurn(_prompt, opts) {
                for (const args of spawn) answers.push(await opts.controlToolBridge.spawnAgent(args));
                throw new Error("the test ends the turn here");
            },
        });
        const turn = () => assert.rejects(run("s-spawn", 0, { config: { computeTarget: REMOTE_TARGET.computeTarget } }), /the test ends the turn here/);
        const namedRefusal = `[SYSTEM: spawn_agent failed — ${REMOTE_NAMED_AGENT_REFUSAL}]`;

        // An owned lineage: every custom form spawns on the parent's compute target, within the parent's ceiling, with nothing captured.
        owner = { provider: "test", subject: "alice" };
        spawn = [{ task: "look into it" }, { task: "look into it", tool_names: ["read_facts"] }];
        await turn();
        assert.match(answers[0], /Sub-agent spawned successfully/);
        assert.match(answers[1], /Sub-agent spawned successfully/);
        assert.deepEqual(created.map((opts) => opts.computeTarget), [REMOTE_TARGET.computeTarget, REMOTE_TARGET.computeTarget]);
        assert.deepEqual(created.map((opts) => opts.toolCeiling), [ceiling, ceiling]);
        assert.deepEqual(created.map((opts) => opts.toolGrant), [undefined, undefined]);
        assert.deepEqual(created[1].toolNames, ["read_facts"]);
        // A named agent, with or without tool_names, is refused before it is read, in words that name the form that works.
        spawn = [{ agent_name: "researcher", task: "look into it" }, { agent_name: "researcher", task: "look into it", tool_names: ["read_facts"] },
            { agent_name: "no-such-agent", task: "look into it" }];
        await turn();
        assert.deepEqual(answers.slice(2), [namedRefusal, namedRefusal, namedRefusal]);
        assert.match(REMOTE_NAMED_AGENT_REFUSAL, /pass task .* without agent_name/);
        // A grant that reaches the bridge (the declaration and the handler leave it out) is refused, and nothing is created.
        spawn = [{ task: "look into it", grant: "all" }];
        await turn();
        assert.match(answers[5], /spawn_agent failed: .*capturing the tools of a session on a compute target is not supported/);
        assert.equal(created.length, 2);
        assert.deepEqual(captures, [], "no tool of the remote parent is captured");

        // An ownerless lineage: a custom child and a named agent are both created on the parent's compute target.
        owner = null;
        spawn = [{ task: "look into it" }, { agent_name: "researcher", task: "look into it" }];
        await turn();
        assert.match(answers[6], /Sub-agent spawned successfully/);
        assert.match(answers[7], /Sub-agent spawned successfully/);
        assert.deepEqual(created.slice(2).map((opts) => [opts.computeTarget, opts.boundAgentName]),
            [[REMOTE_TARGET.computeTarget, undefined], [REMOTE_TARGET.computeTarget, "researcher"]]);
        assert.deepEqual(captures, []);
    } finally {
        Object.assign(PilotSwarmClient.prototype, saved);
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("remote tool policy: spawn_agent is declared to a remote session without grant, tools or workspace, in words that name the form that works", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-compute-spawn-decl-"));
    try {
        const manager = remoteManager(tmpDir);
        const created = [];
        const client = { async createSession(cfg) { created.push(cfg); return remoteHandle(cfg.sessionId); }, async resumeSession() { throw new Error("unexpected resume"); } };
        manager.bindRemoteRuntime("s-decl", { client }, { targetId: "target-remote-1", resume: false });
        // The current orchestration's turn, whose local declaration offers grant and tools.
        const managed = await manager.getOrCreate("s-decl", { ...REMOTE_TARGET, toolCompositionTurn: true }, { turnIndex: 0 });
        const local = ManagedSession.subAgentToolDefs({ toolComposition: true }).find((tool) => tool.name === "spawn_agent");
        assert.ok(local.parameters.properties.grant && local.parameters.properties.tools, "a local session is still offered grant and tools");
        const declared = created[0].tools.find((tool) => tool.name === "spawn_agent");
        const properties = declared.parameters.properties;
        for (const arg of ["grant", "tools", "workspace"]) assert.equal(properties[arg], undefined, arg);
        for (const arg of ["task", "agent_name", "tool_names", "system_message", "model"]) assert.ok(properties[arg], arg);
        assert.doesNotMatch(declared.description, /grant|deprecated/i);
        assert.match(declared.description, /omit agent_name and pass task/);
        assert.match(declared.description, /refused when this session's lineage has an owner/);
        assert.doesNotMatch(properties.tool_names.description, /Deprecated|grant/);
        assert.doesNotMatch(properties.agent_name.description, /grant/);
        assert.match(properties.agent_name.description, /Refused when this session's lineage has an owner/);
        assert.equal(properties.task.description, local.parameters.properties.task.description);

        // Its handler refuses grant and tools, naming the form that works; nothing reaches the bridge.
        const bridgeCalls = [];
        const turnHandlers = managed.buildToolHandlers({ pendingActions: [], queuedActions: [], session: null, waitThreshold: 30 },
            { controlToolBridge: { async spawnAgent(args) { bridgeCalls.push(args); return "spawned"; } } });
        const handler = turnHandlers.find((tool) => tool.name === "spawn_agent").handler;
        for (const [arg, value] of [["grant", "all"], ["tools", ["read_facts"]]]) {
            const answer = await handler({ task: "look into it", [arg]: value });
            assert.ok(answer.startsWith(`Error: spawn_agent does not take ${arg} in a session on a compute target: `), answer);
            assert.ok(answer.endsWith(REMOTE_SPAWN_FORM), answer);
        }
        assert.deepEqual(bridgeCalls, []);
        assert.equal(await handler({ task: "look into it", tool_names: ["read_facts"] }), "spawned");
        assert.deepEqual(bridgeCalls.map((args) => args.tool_names), [["read_facts"]]);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("runTurn: an image turn of a session on a compute target starts or leases no local client; its images follow the model's declared vision", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-compute-image-"));
    try {
        const { manager, run } = storeOwnedTurns(tmpDir, storeOwnedProvider([]));
        let localClients = 0;
        manager.ensureClient = async () => { localClients += 1; throw new Error("no local client in this test"); };
        const sent = [];
        manager.getOrCreate = async () => ({
            async runTurn(prompt, opts) {
                sent.push({ prompt, attachments: opts.attachments });
                throw new Error("the test ends the turn here");
            },
        });
        await assert.rejects(run("s-img", 0, {
            prompt: "what is in the picture?", config: { ...REMOTE_TARGET, model: "remote-model" },
            attachments: [{ filename: "pic.png", contentType: "image/png", sizeBytes: 10 }],
        }), /the test ends the turn here/);
        assert.equal(localClients, 0, "no local client is started or leased to look up the model's vision");
        assert.equal(sent.length, 1);
        assert.equal(sent[0].attachments, undefined);
        assert.ok(sent[0].prompt.includes("[image attachment 'pic.png' omitted — model 'remote-model' does not support image input]"), sent[0].prompt);

        // A model whose catalog entry declares vision is answered from the declaration, with no client either (while the session's runtime is bound).
        manager.setModelProviders({
            defaultModel: undefined,
            allProviders: [],
            normalize: (ref) => ref,
            getDescriptor: (ref) => (ref === "seeing-model" ? { modelName: "seeing-model", vision: { maxImages: 2 } } : undefined),
        });
        const token = manager.bindRemoteRuntime("s-img", { client: { async createSession() {}, async resumeSession() {} } }, { targetId: "target-remote-1", resume: true });
        assert.deepEqual(await manager.getModelVisionInfo("seeing-model", { sessionId: "s-img" }), { modelId: "seeing-model", known: true, vision: true, maxImages: 2 });
        assert.deepEqual(await manager.getModelVisionInfo("remote-model", { sessionId: "s-img" }), { modelId: "remote-model", known: false, vision: false });
        await manager.releaseRemoteRuntime("s-img", token);
        assert.equal(localClients, 0);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("SessionManager: turn 0 and an epoch start create the remote conversation, a later turn only resumes it, and a failed open is retryable in fixed words", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-compute-open-"));
    try {
        const manager = remoteManager(tmpDir);
        const opened = [];
        const client = (tag) => ({
            async createSession(cfg) { opened.push(`create:${tag}`); return remoteHandle(cfg.sessionId); },
            async resumeSession(id) { opened.push(`resume:${tag}`); return remoteHandle(id); },
            async deleteSession(id) { opened.push(`delete:${tag}:${id}`); },
        });
        const turn = async (tag, bind, open) => {
            const token = manager.bindRemoteRuntime("s-open", { client: client(tag) }, { targetId: "target-remote-1", ...bind });
            await manager.getOrCreate("s-open", REMOTE_TARGET, open);
            await manager.releaseRemoteRuntime("s-open", token);
        };
        // A fresh conversation on a remote that holds the old one deletes the old one first.
        await turn("turn0", { resume: true }, { turnIndex: 0 });
        await turn("epoch", { resume: true }, { turnIndex: 4, epochStart: true, transcriptEpoch: 1 });
        await turn("held", { resume: true }, { turnIndex: 5 });
        await turn("fresh0", { resume: false }, { turnIndex: 0 });
        await turn("freshEpoch", { resume: false }, { turnIndex: 6, epochStart: true, transcriptEpoch: 2 });
        assert.deepEqual(opened, ["delete:turn0:s-open", "create:turn0", "delete:epoch:s-open", "create:epoch", "resume:held", "create:fresh0",
            "create:freshEpoch"]);

        // Past turn 0, a remote that does not hold the conversation lost it: the turn is refused for a retry, and no empty conversation is created.
        const lostState = manager.bindRemoteRuntime("s-open", { client: client("lost-state") }, { targetId: "target-remote-1", resume: false });
        await assert.rejects(manager.getOrCreate("s-open", REMOTE_TARGET, { turnIndex: 8 }), (err) => isRemoteRuntimeError(err)
            && err.code === "REMOTE_RUNTIME_UNAVAILABLE" && err.terminal === false && /does not hold this session's conversation/.test(err.message));
        assert.equal(opened.length, 7, "nothing is opened on a remote that lost the conversation");
        assert.equal(manager.get("s-open"), null);
        assert.equal(await grantState(manager, "s-open"), "none");
        await manager.releaseRemoteRuntime("s-open", lostState);

        // The remote no longer holds the conversation: no "Session not found" reaches the error's message, which local recovery reads.
        const lost = {
            async createSession() { throw new Error("unexpected create"); },
            async resumeSession(id) { throw new Error(`Session not found: ${id}`); },
        };
        const token = manager.bindRemoteRuntime("s-open", { client: lost }, { targetId: "target-remote-1", resume: true });
        await assert.rejects(manager.getOrCreate("s-open", REMOTE_TARGET, { turnIndex: 9 }), (err) => isRemoteRuntimeError(err)
            && err.code === "REMOTE_RUNTIME_UNAVAILABLE" && err.terminal === false
            && !/Session not found/.test(err.message) && /Session not found/.test(err.cause?.message));
        await manager.releaseRemoteRuntime("s-open", token);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("SessionManager: a fresh remote conversation is created after the delete of the old one answers; a delete that does not answer fails for a retry", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-compute-delete-"));
    try {
        const manager = remoteManager(tmpDir);
        manager.remoteReleaseDeadlineMs = 50;
        const calls = [];
        const client = (tag, deleteSession) => ({
            async createSession(cfg) { calls.push(`create:${tag}`); return remoteHandle(cfg.sessionId); },
            async resumeSession(id) { calls.push(`resume:${tag}`); return remoteHandle(id); },
            deleteSession(id) { calls.push(`delete:${tag}`); return deleteSession(id); },
        });
        const within = (promise, ms) => Promise.race([promise.then(() => true, () => true), new Promise((resolve) => setTimeout(() => resolve(false), ms))]);

        // A delete the remote refuses at once (it holds no such session) still lets the create run.
        for (const [tag, deleteSession] of [
            ["fails", async () => { throw new Error("Session not found: s-del"); }],
            ["throws", () => { throw new Error("remote delete threw"); }],
        ]) {
            const token = manager.bindRemoteRuntime("s-del", { client: client(tag, deleteSession) }, { targetId: "target-remote-1", resume: true });
            assert.ok(await manager.getOrCreate("s-del", REMOTE_TARGET, { turnIndex: 0 }));
            await manager.releaseRemoteRuntime("s-del", token);
        }
        assert.deepEqual(calls, ["delete:fails", "create:fails", "delete:throws", "create:throws"]);

        // A delete that does not answer could still remove the fresh conversation: no create is sent, and the turn is retried.
        calls.length = 0;
        const token = manager.bindRemoteRuntime("s-del", { client: client("hangs", () => new Promise(() => {})) }, { targetId: "target-remote-1", resume: true });
        const opening = manager.getOrCreate("s-del", REMOTE_TARGET, { turnIndex: 0 });
        assert.equal(await within(opening, 2_000), true, "a hung delete does not hold the open past its deadline");
        await assert.rejects(opening, (err) => isRemoteRuntimeError(err) && err.code === "REMOTE_RUNTIME_UNAVAILABLE" && err.terminal === false);
        assert.deepEqual(calls, ["delete:hangs"]);
        assert.equal(manager.get("s-del"), null);
        assert.equal(await grantState(manager, "s-del"), "none");
        await manager.releaseRemoteRuntime("s-del", token);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("runTurn: a store-owned turn passes the gate before its runtime is bound, binds it for its own target, and commits the sandbox's archive", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-compute-store-owned-"));
    try {
        const log = [];
        const { manager, sessionStore, run } = storeOwnedTurns(tmpDir, storeOwnedProvider(log));
        const binds = [];
        const bind = manager.bindRemoteRuntime.bind(manager);
        manager.bindRemoteRuntime = (sessionId, binding, options) => { binds.push({ ...options }); return bind(sessionId, binding, options); };
        manager.getOrCreate = async (sessionId, config) => {
            // The native session runs on the runtime bound for the session's own target only (RemoteRuntimeHost.requireBinding).
            manager.requireRemoteRuntime(sessionId, config.computeTarget);
            return { async runTurn() { return { type: "completed", content: "done" }; } };
        };
        const result = await run("s-own", 0);
        assert.equal(result.type, "completed", JSON.stringify(result));
        assert.equal(result.snapshotVersion, 1);
        assert.deepEqual(binds, [{ targetId: "target-remote-1", resume: false }]);
        assert.deepEqual(log, ["open", "close"]);
        assert.equal(manager.hasRemoteRuntime("s-own"), false, "the binding is released");
        const head = await sessionStore.probeSnapshotArchive("s-own", 0);
        assert.equal(head.version, 1);
        assert.equal(head.turnKey, "s-own-turn-0");
        assert.equal(fs.existsSync(path.join(tmpDir, "s-own")), false, "nothing local was made for the session");
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("runTurn: a store-owned session whose id the store cannot carry (a dot) is refused for good before the store is read, a sandbox opened or anything written", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-compute-store-owned-id-"));
    try {
        const log = [];
        const provider = storeOwnedProvider(log);
        const { manager, sessionStore, run } = storeOwnedTurns(tmpDir, provider);
        // Every call on the worker's session store is recorded.
        const storeCalls = [];
        const proto = Object.getPrototypeOf(sessionStore);
        for (const name of Object.getOwnPropertyNames(proto)) {
            const method = Object.getOwnPropertyDescriptor(proto, name)?.value;
            if (name === "constructor" || typeof method !== "function") continue;
            sessionStore[name] = (...args) => { storeCalls.push(name); return method.apply(sessionStore, args); };
        }
        const binds = [];
        const bind = manager.bindRemoteRuntime.bind(manager);
        manager.bindRemoteRuntime = (sessionId, binding, options) => { binds.push(sessionId); return bind(sessionId, binding, options); };
        manager.getOrCreate = async () => { throw new Error("unexpected native session open"); };
        const refused = /^STORE_OWNED_SESSION_ID_UNSUPPORTED: a store-owned session's id must be 1 to 128 letters, digits, '-' or '_'/;
        for (const turnIndex of [0, 1]) {
            const result = await run("s.dotted", turnIndex);
            assert.equal(result.type, "error", JSON.stringify(result));
            assert.equal(result.retryable, false, "settled, not retried");
            assert.match(result.message, refused);
        }
        // The turn runner refuses it as well, before its probe.
        await assert.rejects(runStoreOwnedRemoteTurn({
            sessionId: "s.dotted", epoch: 0, turnKey: "s.dotted-turn-0", target: parseStoreOwnedTarget(sampleTarget()), store: sessionStore, provider,
            requestHandler: {}, runBody: async () => { throw new Error("unexpected body"); },
        }), (err) => err?.name === "StoreOwnedError" && err.code === "STORE_OWNED_SESSION_ID_UNSUPPORTED" && err.terminal === true && refused.test(err.message));
        assert.deepEqual(storeCalls, [], "the store is neither read nor written");
        assert.deepEqual(log, [], "no sandbox is opened");
        assert.deepEqual(binds, [], "no runtime is bound");
        assert.equal(manager.hasRemoteRuntime("s.dotted"), false);
        assert.deepEqual(fs.readdirSync(tmpDir, { recursive: true }).filter((name) => String(name).includes("dotted")), [], "nothing was written for the session");
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("runTurn: a store-owned turn resumes whenever the store holds a head, on a warm or a cold sandbox; it creates only without one and holds a later turn without one", async () => {
    for (const cold of [false, true]) {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-compute-store-owned-resume-"));
        try {
            const log = [];
            const provider = storeOwnedProvider(log, { cold });
            const opened = [];
            provider.client = {
                async createSession(cfg) { opened.push("create"); return remoteHandle(cfg.sessionId); },
                async resumeSession(id) { opened.push("resume"); return remoteHandle(id); },
                async deleteSession() { opened.push("delete"); },
            };
            const { manager, sessionStore, run } = storeOwnedTurns(tmpDir, provider);
            const binds = [];
            const bind = manager.bindRemoteRuntime.bind(manager);
            manager.bindRemoteRuntime = (sessionId, binding, options) => { binds.push(options.resume); return bind(sessionId, binding, options); };
            // The native session opens on the bound client as every turn opens it (a later turn bound with resume: false is refused there as lost
            // state); only the model run is faked.
            const getOrCreate = manager.getOrCreate.bind(manager);
            manager.getOrCreate = async (...args) => {
                await getOrCreate(...args);
                return { async runTurn() { return { type: "completed", content: "done" }; } };
            };
            const committed = async (turnIndex, input) => {
                const result = await run("s-resume", turnIndex, input);
                assert.equal(result.type, "completed", JSON.stringify(result));
                return result.snapshotVersion;
            };

            assert.equal(await committed(0), 1);
            // A later turn lands on a sandbox that holds the stored head, kept warm or hydrated from its archive: the native session is there, so it
            // is resumed.
            assert.equal(await committed(1), 2);
            // The first turn of a new epoch: the epoch has no head yet, so its conversation is created on a fresh sandbox.
            assert.equal(await committed(2, { epochStart: true, transcriptEpoch: 1 }), 1);
            assert.equal(await committed(3, { transcriptEpoch: 1 }), 2);
            assert.deepEqual(binds, [false, true, false, true], cold ? "cold" : "warm");
            assert.deepEqual(opened, ["create", "resume", "create", "resume"], "no native session is deleted or created over a stored head");
            const hydrate = cold ? ["hydrate:v1"] : [];
            assert.deepEqual(log, ["open", "close", "open", ...hydrate, "close", "open", "close", "open", ...hydrate, "close"]);
            assert.equal((await sessionStore.probeSnapshotArchive("s-resume", 0)).version, 2);
            assert.equal((await sessionStore.probeSnapshotArchive("s-resume", 1)).version, 2);

            // A later turn of a session whose store holds no head is held before any sandbox is opened or runtime bound: no empty conversation starts.
            const opens = log.length;
            const held = await run("s-none", 1);
            assert.equal(held.type, "error");
            assert.match(held.message, /^STORE_OWNED_STATE_MISSING: /);
            assert.equal(log.length, opens);
            assert.equal(binds.length, 4);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    }
});

test("runTurn: the model handler a store-owned turn gives its provider serves that turn's binding; an earlier turn's handler is refused", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-compute-store-owned-pin-"));
    try {
        const provider = storeOwnedProvider([]);
        const { manager, run } = storeOwnedTurns(tmpDir, provider);
        // A request to another origin: refused by the grant's destination check when the handler serves the grant, before it when not.
        const elsewhere = (handler) => handler.sendRequest(
            new Request("https://elsewhere.example.test/v1/chat/completions", { method: "POST", body: "{}" }),
            { requestId: "r1", sessionId: "s-pin", transport: "http", url: "", headers: {}, signal: new AbortController().signal },
        ).then(() => "sent", (err) => err.message);
        // Until the turn binds its lease's client the session holds no grant, so the turn's handler serves nothing and is pinned to nothing yet.
        const beforeBind = [];
        const bind = manager.bindRemoteRuntime.bind(manager);
        manager.bindRemoteRuntime = (sessionId, binding, options) => {
            beforeBind.push(elsewhere(provider.handlers.at(-1)));
            return bind(sessionId, binding, options);
        };
        const probes = [];
        const getOrCreate = manager.getOrCreate.bind(manager);
        manager.getOrCreate = async (...args) => {
            // The open grants the session's model to this turn's binding.
            await getOrCreate(...args);
            probes.push(await Promise.all(provider.handlers.map(elsewhere)));
            return { async runTurn() { return { type: "completed", content: "done" }; } };
        };
        assert.equal((await run("s-pin", 0)).type, "completed");
        assert.equal((await run("s-pin", 1)).type, "completed");
        assert.equal(provider.handlers.length, 2);
        assert.notEqual(provider.handlers[0], provider.handlers[1], "each turn gives its provider a handler of its own");
        assert.deepEqual((await Promise.all(beforeBind)).map((message) => /holds no model grant on this worker/.test(message)), [true, true]);
        // The handler made before the turn's bind serves that turn's grant.
        assert.match(probes[0][0], /refusing a model request to/);
        assert.match(probes[1][1], /refusing a model request to/);
        // A client kept from turn 0 holds turn 0's handler: turn 1's grant is refused to it.
        assert.match(probes[1][0], /bound for an earlier turn of this session/);
        // Once the turn released its binding, its handler serves nothing.
        assert.match(await elsewhere(provider.handlers[1]), /holds no model grant on this worker/);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("runTurn: a store-owned lease's client serves one session at a time: one another session's turn holds is refused for a retry, its lease closed", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-compute-store-owned-client-"));
    try {
        const log = [];
        // Every lease gets the same client, as a provider that shares one client across the sessions of a sandbox host would.
        const { manager, run } = storeOwnedTurns(tmpDir, storeOwnedProvider(log));
        let nested;
        manager.getOrCreate = async (sessionId) => {
            if (sessionId === "s-a") nested = await run("s-b", 0).then((result) => result, (err) => err);
            return { async runTurn() { return { type: "completed", content: "done" }; } };
        };
        assert.equal((await run("s-a", 0)).type, "completed");
        assert.ok(isRemoteRuntimeError(nested) && nested.code === "REMOTE_RUNTIME_BOUND" && nested.terminal === false, String(nested?.message ?? nested));
        assert.match(nested.message, /already bound to another session/);
        assert.deepEqual(log.splice(0), ["open", "open", "invalidate:turn-failed", "close", "close"]);
        // Once that turn released it, the client may serve the other session.
        assert.equal((await run("s-b", 0)).type, "completed");
        assert.deepEqual(log, ["open", "close"]);
        assert.equal(manager.hasRemoteRuntime("s-a") || manager.hasRemoteRuntime("s-b"), false);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("runTurn: a store-owned turn whose native resume outlives the remote open deadline fails for a retry and drops its sandbox cache; the late handle is never published", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-compute-store-owned-open-deadline-"));
    try {
        const log = [];
        const provider = storeOwnedProvider(log);
        const { manager, sessionStore, run } = storeOwnedTurns(tmpDir, provider);
        // The provider's open and the native create or resume that follows it have the same default deadline: the turn holds the session lock through
        // both, and neither hung open holds it longer than the other.
        assert.equal(STORE_OWNED_DEFAULT_DEADLINES_MS.open, manager.remoteOpenDeadlineMs);
        manager.remoteOpenDeadlineMs = 50;
        manager.remoteReleaseDeadlineMs = 50;
        await sessionStore.commitSnapshotArchive("s-slow", { baseVersion: 0, turnKey: "s-slow-turn-0", archiveBytes: new Uint8Array([1]), codec: "gzip" }, 0);
        let answer;
        const late = [];
        provider.client = {
            async createSession() { throw new Error("unexpected create"); },
            resumeSession: (id) => new Promise((resolve) => { answer = () => resolve(remoteHandle(id, late, "late")); }),
        };
        await assert.rejects(run("s-slow", 1), (err) => isRemoteRuntimeError(err) && err.code === "REMOTE_RUNTIME_UNAVAILABLE" && err.terminal === false);
        assert.deepEqual(log.splice(0), ["open", "invalidate:turn-failed", "close"], "the sandbox cache is dropped and the lease closed");
        assert.equal(manager.hasRemoteRuntime("s-slow"), false, "the binding is released");
        answer();
        await new Promise((resolve) => setTimeout(resolve, 20));
        assert.equal(manager.get("s-slow"), null, "the late handle is never published");
        assert.deepEqual(late, ["disconnect:late"], "the late handle is disconnected");
        assert.equal((await sessionStore.probeSnapshotArchive("s-slow", 0)).version, 1, "the stored head stands");
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("runTurn: a store-owned turn is never replayed, reset or failed for a lost conversation or transport, and drops its sandbox cache", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-compute-recovery-"));
    try {
        const calls = [];
        const catalog = {
            async getSession(id) { return { sessionId: id, owner: null, isSystem: false }; },
            async recordEvents(_id, events) { calls.push(...events.map((event) => `event:${event.eventType}`)); },
            async updateSession(_id, patch) { calls.push(`update:${patch.state ?? "fields"}`); },
            async upsertSessionMetricSummary() { calls.push("metric-summary"); },
        };
        const log = [];
        const provider = storeOwnedProvider(log);
        const { manager, sessionStore, run: runAt } = storeOwnedTurns(tmpDir, provider, { catalog });
        manager.resetSessionState = async () => { calls.push("resetSessionState"); };
        manager.invalidateWarmSession = async () => { calls.push("invalidateWarmSession"); };
        // The store holds the session's turn 0: each attempt of turn 1 resumes it, on a sandbox that holds that head.
        await sessionStore.commitSnapshotArchive("s-rec", { baseVersion: 0, turnKey: "s-rec-turn-0", archiveBytes: new Uint8Array([1]), codec: "gzip" }, 0);
        const run = () => runAt("s-rec", 1);
        const unavailable = (err) => isRemoteRuntimeError(err) && err.code === "REMOTE_RUNTIME_UNAVAILABLE" && err.terminal === false;
        const noLocalRecovery = () => {
            for (const call of ["update:failed", "event:session.lossy_handoff", "event:system.message", "metric-summary", "resetSessionState", "invalidateWarmSession"]) {
                assert.equal(calls.includes(call), false, `${call} for a session on a compute target`);
            }
        };
        // Every attempt below ends before its commit: its sandbox cache is dropped, its lease closed and its binding released.
        const cacheDropped = () => {
            assert.deepEqual(log.splice(0), ["open", "invalidate:turn-failed", "close"]);
            assert.equal(manager.hasRemoteRuntime("s-rec"), false, "the binding is released");
        };

        // The open itself: the remote no longer holds the conversation. No fresh conversation is created to replay the turn.
        const opens = [];
        provider.client = {
            async createSession(cfg) { opens.push("create"); return remoteHandle(cfg.sessionId); },
            async resumeSession(id) { opens.push("resume"); throw new Error(`Session not found: ${id}`); },
        };
        await assert.rejects(run(), unavailable);
        assert.deepEqual(opens, ["resume"]);
        cacheDropped();

        // An open that fails in the words local recovery reads.
        const getOrCreate = manager.getOrCreate;
        for (const message of ["Session not found: s-rec", "SESSION_STATE_MISSING: turn 1 expected resumable Copilot session state for s-rec"]) {
            manager.getOrCreate = async () => { opens.push("open"); throw new Error(message); };
            await assert.rejects(run(), (err) => err?.name === "StoreOwnedError" && err.code === "STORE_OWNED_SESSION_UNAVAILABLE" && err.terminal === false);
            cacheDropped();
        }
        // A run that loses its conversation or reports a broken transcript.
        for (const message of ["Session not found: s-rec", "assistant message with 'tool_calls' must be followed by tool messages responding to each 'tool_call_id'"]) {
            manager.getOrCreate = async () => {
                opens.push("open");
                return { async runTurn() { return { type: "error", message }; } };
            };
            await assert.rejects(run(), unavailable);
            cacheDropped();
        }
        // A run whose remote runtime connection is lost, returned or thrown: never the connection-closed wording, whose orchestration retry
        // recovers a local runtime (and after its retries records a lossy handoff).
        for (const runTurn of [
            async () => ({ type: "error", message: "Connection is closed", transportLoss: true }),
            async () => ({ type: "error", message: "Connection is disposed", transportLoss: true }),
            async () => { throw new Error("Connection is disposed"); },
            // The same words without the transport-loss flag: the inactivity watchdog, and a session error.
            async () => ({ type: "error", message: "No events from the Copilot CLI subprocess for 300s — connection is closed or the subprocess is wedged; treating the turn as lost." }),
            async () => ({ type: "error", message: "Execution failed: Connection is closed" }),
        ]) {
            manager.getOrCreate = async () => { opens.push("open"); return { runTurn }; };
            await assert.rejects(run(), (err) => unavailable(err) && !/Connection is closed/i.test(err.message));
            cacheDropped();
        }
        assert.deepEqual(opens, ["resume", ...Array(9).fill("open")], "one open per attempt: no recovery opens again");
        noLocalRecovery();

        // Refusals that repeating cannot fix settle the turn for good, its cache dropped all the same: the worker's broker refused a model request of
        // the run, or the remote refused the session's tools as duplicates when it opened (the retryable open failure carries that cause).
        manager.getOrCreate = async () => ({ async runTurn() { return { type: "error", message: "refusing a model request to https://elsewhere.example.test/v1/files" }; } });
        const brokerRefused = await run();
        assert.equal(brokerRefused.type, "error");
        assert.equal(brokerRefused.retryable, false);
        assert.match(brokerRefused.message, /^STORE_OWNED_BROKER_REFUSED: /);
        cacheDropped();
        manager.getOrCreate = getOrCreate;
        provider.client = {
            async createSession() { throw new Error("unexpected create"); },
            async resumeSession() { throw new Error("Duplicate tool name: wait"); },
        };
        const toolsRefused = await run();
        assert.equal(toolsRefused.type, "error");
        assert.equal(toolsRefused.retryable, false);
        assert.match(toolsRefused.message, /^STORE_OWNED_SESSION_UNAVAILABLE: the remote runtime refused the session's tool declarations as a duplicate/);
        cacheDropped();

        // A binding the turn did not make is never taken over: the turn is refused for a retry before any sandbox is opened, so its handler can never
        // use that binding's grant.
        const stale = manager.bindRemoteRuntime("s-rec", { client: provider.client }, { targetId: "target-remote-1", resume: true });
        await assert.rejects(run(), (err) => isRemoteRuntimeError(err) && err.code === "REMOTE_RUNTIME_BOUND" && err.terminal === false);
        assert.deepEqual(log.splice(0), [], "no sandbox was opened");
        assert.equal(manager.hasRemoteRuntime("s-rec"), true, "the binding stands");
        await manager.releaseRemoteRuntime("s-rec", stale);

        noLocalRecovery();
        assert.equal((await sessionStore.probeSnapshotArchive("s-rec", 0)).version, 1, "the stored head stands");
        assert.equal(fs.existsSync(path.join(tmpDir, "s-rec")), false, "nothing local was made for the session");
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("runTurn: a cancelled store-owned attempt returns cancelled, commits no snapshot and drops its sandbox cache; its retry runs the turn from the stored head (#382)", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-compute-store-owned-cancelled-"));
    try {
        const events = [];
        const calls = [];
        const catalog = {
            async getSession(id) { return { sessionId: id, owner: null, isSystem: false }; },
            async recordEvents(_id, list) { events.push(...list); calls.push(...list.map((event) => `event:${event.eventType}`)); },
            async updateSession(_id, patch) { calls.push(`update:${patch.state ?? "fields"}`); },
            async upsertSessionMetricSummary() { calls.push("metric-summary"); },
        };
        const log = [];
        const { manager, sessionStore, handlers } = storeOwnedTurns(tmpDir, storeOwnedProvider(log), { catalog });
        manager.resetSessionState = async () => { calls.push("resetSessionState"); };
        // The store holds the session's turn 0; every attempt of turn 1 runs under the same turn key.
        await sessionStore.commitSnapshotArchive("s-cut", { baseVersion: 0, turnKey: "s-cut-turn-0", archiveBytes: new Uint8Array([1]), codec: "gzip" }, 0);
        let cancelled = false;
        const ctx = { traceInfo() {}, traceWarn() {}, isCancelled: () => cancelled };
        const attempt = () => handlers.get("runTurn")(ctx, {
            sessionId: "s-cut", prompt: "hello", config: { ...REMOTE_TARGET }, turnIndex: 1, snapshot: { turnKey: "s-cut-turn-1" },
        });
        // The activity's lock is lost during the run. The aborted run may still report a completion, a lost remote conversation or transport (not
        // failed for a retry), or a refusal that would otherwise settle the turn for good (the worker's model broker refused a request).
        const aborted = [
            { type: "completed", content: "aborted" },
            { type: "error", message: "Connection is closed", transportLoss: true },
            { type: "error", message: "Execution failed: Connection is closed" },
            { type: "error", message: "Session not found: s-cut" },
            { type: "error", message: "assistant message with 'tool_calls' must be followed by tool messages responding to each 'tool_call_id'" },
            { type: "error", message: "refusing a model request to https://elsewhere.example.test/v1/files" },
        ];
        for (const ran of aborted) {
            cancelled = false;
            let runs = 0;
            manager.getOrCreate = async () => ({ async runTurn() { runs += 1; cancelled = true; return ran; } });
            const result = await attempt();
            assert.equal(result.type, "cancelled", JSON.stringify(ran));
            assert.equal(runs, 1, "no recovery runs the turn again");
            assert.deepEqual(log.splice(0), ["open", "invalidate:turn-cancelled", "close"]);
            assert.equal(manager.hasRemoteRuntime("s-cut"), false, "the binding is released");
            const head = await sessionStore.probeSnapshotArchive("s-cut", 0);
            assert.equal(head.version, 1, "nothing was committed");
            assert.equal(head.turnKey, "s-cut-turn-0");
        }
        assert.deepEqual(events.filter((event) => event.eventType === "session.snapshot_unpublished").map((event) => event.data.reason),
            aborted.map(() => "cancelled"));
        for (const call of ["update:failed", "event:session.lossy_handoff", "event:system.message", "resetSessionState"]) {
            assert.equal(calls.includes(call), false, `${call} for a cancelled attempt on a compute target`);
        }

        // The retry is not answered from a stored cancelled result: it runs the turn on the stored head and commits it.
        cancelled = false;
        manager.getOrCreate = async () => ({ async runTurn() { return { type: "completed", content: "done" }; } });
        const retried = await attempt();
        assert.equal(retried.type, "completed", JSON.stringify(retried));
        assert.equal(retried.snapshotVersion, 2);
        assert.deepEqual(log.splice(0), ["open", "close"]);
        const head = await sessionStore.probeSnapshotArchive("s-cut", 0);
        assert.equal(head.version, 2);
        assert.equal(head.turnKey, "s-cut-turn-1");
        assert.equal(fs.existsSync(path.join(tmpDir, "s-cut")), false, "nothing local was made for the session");
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("resetSessionState: a session on a compute target only forgets its warm handle, with no local client, directory or session store", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-compute-reset-"));
    try {
        const storeCalls = [];
        const sessionStore = new Proxy({}, {
            get: (_target, property) => (property === "then" ? undefined : async () => { storeCalls.push(String(property)); return false; }),
        });
        const manager = remoteManager(tmpDir, { sessionStore });
        let localClients = 0;
        manager.ensureClient = async () => { localClients += 1; throw new Error("no local client in this test"); };
        const log = [];
        const token = manager.bindRemoteRuntime("s-reset", { client: {
            async createSession(cfg) { return remoteHandle(cfg.sessionId, log, "c1"); },
            async resumeSession(id) { return remoteHandle(id, log, "c1"); },
        } }, { targetId: "target-remote-1", resume: false });
        await manager.getOrCreate("s-reset", REMOTE_TARGET, { turnIndex: 0 });
        // Whatever is in a directory of this worker under the session's id is not the session's.
        const dir = path.join(tmpDir, "s-reset");
        fs.mkdirSync(dir);
        fs.writeFileSync(path.join(dir, "marker"), "kept");

        await manager.resetSessionState("s-reset");
        assert.equal(manager.get("s-reset"), null);
        assert.deepEqual(log, ["disconnect:c1"]);
        // After the turn's binding is released, the session's config still names its target.
        await manager.releaseRemoteRuntime("s-reset", token);
        await manager.resetSessionState("s-reset", { lockHeld: true });

        assert.equal(localClients, 0, "no local client is started or leased");
        assert.deepEqual(storeCalls, [], "the session store is not touched");
        assert.equal(fs.readFileSync(path.join(dir, "marker"), "utf8"), "kept");
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("SessionManager: a config stored with computeTarget null names no compute target: its reset, image check and delegation are local", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-compute-null-"));
    try {
        const manager = new SessionManager(undefined, null, {}, tmpDir);
        manager.setConfig("s-null", { computeTarget: null });
        manager.ensureClient = async () => { throw new Error("no local client in this test"); };
        manager.ensureClientForKey = async () => ({
            async listModels() { return [{ id: "catalog-model", capabilities: { supports: { vision: true } } }]; },
        });

        // A state reset removes the session's local directory.
        const dir = path.join(tmpDir, "s-null");
        fs.mkdirSync(dir);
        fs.writeFileSync(path.join(dir, "marker"), "local");
        await manager.resetSessionState("s-null");
        assert.equal(fs.existsSync(dir), false);

        // Its images follow the local model catalog.
        assert.deepEqual(await manager.getModelVisionInfo("catalog-model", { sessionId: "s-null" }), { modelId: "catalog-model", known: true, vision: true });

        // Its tools are not refused to a Workflow or a child for a compute target.
        for (const forSpawn of [false, true]) {
            await assert.rejects(manager.captureWorkflowToolBinding("s-null", forSpawn), (err) => !(err instanceof ComputeTargetError));
        }
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("spawnChildSession: a child of a session on a compute target is created on that target, with no worker folders", async () => {
    const created = [];
    const saved = { start: PilotSwarmClient.prototype.start, stop: PilotSwarmClient.prototype.stop, createSession: PilotSwarmClient.prototype.createSession };
    PilotSwarmClient.prototype.start = async function () {};
    PilotSwarmClient.prototype.stop = async function () {};
    PilotSwarmClient.prototype.createSession = async function (opts) { created.push(opts); return { async send() {} }; };
    try {
        const manager = new SessionManager(undefined, null, {}, os.tmpdir());
        const handlers = new Map();
        registerActivities({ registerActivity: (name, fn) => handlers.set(name, fn) }, manager, null, undefined, null, undefined, "sqlite::memory:");
        const spawnChild = (config) => handlers.get("spawnChildSession")({ traceInfo() {} }, { parentSessionId: "p-1", config, task: "do it" });
        const folders = { workspaceDefaults: { home: { root: "home", required: false } }, workingDirectory: "/worker/dir" };

        await spawnChild({ computeTarget: REMOTE_TARGET.computeTarget, ...folders });
        assert.deepEqual(created[0].computeTarget, REMOTE_TARGET.computeTarget);
        assert.equal(created[0].workspaceDefaults, undefined);
        assert.equal(created[0].workingDirectory, undefined);
        await assert.rejects(spawnChild({ computeTarget: REMOTE_TARGET.computeTarget, workspace: { root: "git", folder: "repo" } }), ComputeTargetError);
        assert.equal(created.length, 1, "refused before the child is created");

        // A local parent's child takes its folders, as before.
        await spawnChild(folders);
        assert.equal(created[1].computeTarget, undefined);
        assert.deepEqual(created[1].workspaceDefaults, folders.workspaceDefaults);
        assert.equal(created[1].workingDirectory, "/worker/dir");
    } finally {
        Object.assign(PilotSwarmClient.prototype, saved);
    }
});
