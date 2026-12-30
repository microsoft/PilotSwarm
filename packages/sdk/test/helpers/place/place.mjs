/**
 * What the place pass (plugin.mjs) changes, in a test (setup.mjs) and in a Worker process of a test (child.mjs).
 * In every database that a test migrates, tool sandboxes are on and the deployment's default place is a sandbox of its own.
 * Each Worker and client that has no sandbox provider gets the one of the pass, and each session without an owner gets one.
 * A test that names a place, sets a default or registers a provider keeps its own.
 */
import { basename, dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { addSandboxSupport, folderOf } from "./folders.mjs";

const profileId = process.env.PS_TEST_PLACE;
const file = process.env.PS_TEST_SANDBOX_MODULE;
const { createToolsSandboxProvider } = await import(/* @vite-ignore */ file ? pathToFileURL(resolve(file)).href : "./stand-in.mjs");
export const provider = await createToolsSandboxProvider({ profileId, folderOf });

/** What really ran in a sandbox: a test that passes without one says nothing about the place. */
export const counts = {
    acquires: 0,
    /** The sessions and the tool calls in a sandbox: { test, dedicated, worker, calls: { <tool>: <count> }, failed? } for each test. */
    tests: new Map(),
    /** The id of the running test, or null between tests. */
    test: null,
    /** allocationId -> the test that acquired it first. */
    sandboxes: new Map(),
    /** A sandbox of one test that a later test used again: its file cannot lose its sandboxes after each test. */
    continued: false,
};
/** Outside a test, for example in a beforeAll, the name is "". */
const ofTest = () => {
    const test = process.env.PS_TEST_PLACE_TEST ?? "";
    if (!counts.tests.has(test)) counts.tests.set(test, { test, dedicated: 0, worker: 0, calls: {} });
    return counts.tests.get(test);
};

function countCalls(sandbox) {
    const { invoke } = sandbox;
    sandbox.invoke = function invokeAndCount(call, signal) {
        const test = ofTest();
        const { calls } = test;
        calls[call.name] = (calls[call.name] ?? 0) + 1;
        // A test that wants no file passes also when its command could not write one. So the report counts these calls.
        const count = () => { (test.failed ??= {})[call.name] = (test.failed[call.name] ?? 0) + 1; };
        const answer = invoke.call(this, call, signal);
        Promise.resolve(answer).then(({ result, exitCode }) => { if (exitCode || (result?.resultType && result.resultType !== "success")) count(); }, count);
        return answer;
    };
}

const { acquire } = provider;
provider.acquire = async function acquireAndCount(request) {
    counts.acquires += 1;
    const id = request?.binding?.allocationId;
    if (id && !counts.sandboxes.has(id)) counts.sandboxes.set(id, counts.test);
    const first = counts.sandboxes.get(id);
    if (first && counts.test && first !== counts.test) counts.continued = true;
    const handle = await acquire.call(this, request);
    if (handle.sandbox && !Object.isFrozen(handle.sandbox)) countCalls(handle.sandbox);
    return handle;
};

/** The owner of each session that a test creates without one. */
export const OWNER = { provider: "test", subject: "place-pass", email: null, displayName: "Place pass" };

const isRoot = (config) => !config?.parentSessionId && !config?.isSystem && !config?.serviceKind;

/** The registry of the first Worker that started, to prepare a session that a test writes directly into the catalog. */
let registry = null;

const hasProvider = (registry) => registry.listProviders().some(({ id }) => id !== "null");

/** What a test registers itself runs on the Worker, as a deployment does with a tool that it trusts there. */
function trust(tools) {
    for (const tool of Array.isArray(tools) ? tools : []) {
        if (tool && typeof tool === "object" && Object.isExtensible(tool)) tool.sandboxTrustedControl ??= true;
    }
}

/**
 * In a deployment the Cleanup run ends the commands of an ended session and removes its sandbox. A test starts no such run, so
 * each Worker with the provider of the pass does its work. A Worker that is stopped twice has no driver the second time.
 */
const cleanups = new WeakMap();
async function startCleanup(worker) {
    // A test of the Worker's own start and stop has a catalog without a database, so there is nothing to clean up.
    if (typeof worker._catalog?.claimToolsSandboxCleanupBatch !== "function") return;
    const { startCleanupDriver } = await import("../tools-sandbox-cleanup-driver.mjs");
    cleanups.set(worker, startCleanupDriver(worker, { everyMs: 1_000, onError: () => {}, onPoisonItem: () => {} }));
}
async function stopCleanup(worker) {
    const driver = cleanups.get(worker);
    cleanups.delete(worker);
    await driver?.stop();
}

/**
 * The Cleanup run looks at a command at most every 10 seconds; on a Worker the command ends with its session.
 * `sandboxId`: the sandbox of its own that a deleted session had. Its commands end with it.
 */
async function commandsEnd(catalog, sessionId, sandboxId) {
    const running = async () => (sandboxId
        ? !/^(stopped|deleted)$/.test((await catalog.getToolsSandbox(sandboxId))?.computeState ?? "deleted")
        : (await catalog.pool.query(
            `SELECT 1 FROM "${catalog.sql.schema}".managed_tool_calls WHERE session_id = $1 AND job_tree_state = 'running' LIMIT 1`, [sessionId])).rowCount > 0);
    for (const until = Date.now() + 20_000; Date.now() < until && await running().catch(() => false);) await new Promise((done) => setTimeout(done, 250));
}

const adapters = {
    PgSessionCatalog(Catalog) {
        const { initialize, createSession } = Catalog.prototype;
        const initialized = new WeakSet();
        const create = async (catalog, sessionId, options) => {
            const test = ofTest();
            await createSession.call(catalog, sessionId, options);
            if (!process.env.PS_TEST_PLACE_REPORT || !initialized.has(catalog)) return;
            const { rows: [row] } = await catalog.pool.query(`SELECT kind FROM "${catalog.sql.schema}".session_sandbox_bindings WHERE session_id = $1`, [sessionId]).catch(() => ({ rows: [] }));
            if (row) test[row.kind === "dedicated" ? "dedicated" : "worker"] += 1;
        };
        // A session that a test writes into the catalog for a running Worker gets the place that a client would give it.
        Catalog.prototype.createSession = async function createSessionInPlace(sessionId, options) {
            const free = initialized.has(this) && options?.toolsSandbox === undefined
                && !options?.resolveToolsSandboxDefault && !options?.inheritParentToolsSandbox;
            if (free && options?.parentSessionId) return create(this, sessionId, { ...options, inheritParentToolsSandbox: true });
            if (!free || !registry || !isRoot(options)) return create(this, sessionId, options);
            const { providerId, profile } = await registry.resolveProfile(profileId);
            return create(this, sessionId, {
                ...options, owner: options?.owner ?? { ...OWNER }, resolveToolsSandboxDefault: true,
                preparedToolsSandboxDefault: { profile: { providerId, profileId, profileRevision: profile.revision } },
            });
        };
        Catalog.prototype.initialize = async function initializeForPlace(...args) {
            const result = await initialize.apply(this, args);
            initialized.add(this);
            const schema = `"${this.sql.schema}"`;
            // Only the rows that the migrations wrote: a test's own setting stays.
            await this.pool.query(
                `UPDATE ${schema}.feature_flag_settings SET enabled = true
                  WHERE feature_key = 'sessions.tools_sandbox' AND scope = 'cluster' AND NOT enabled AND updated_by = 'migration:0123'`);
            const { rows: [{ count }] } = await this.pool.query(`SELECT count(*)::int AS count FROM ${schema}.tools_sandbox_defaults WHERE scope = 'deployment'`);
            if (count === 0) await this.setToolsSandboxDefault({ scope: "deployment", selection: { kind: "dedicated", profileId }, updatedBy: "test-place" });
            return result;
        };
    },
    PilotSwarmWorker(Worker) {
        const { start, registerTools, setSessionConfig, setWorkspaceProvider } = Worker.prototype;
        Worker.prototype.setWorkspaceProvider = function setWorkspaceProviderInPlace(folders) {
            addSandboxSupport(folders);
            return setWorkspaceProvider.call(this, folders);
        };
        const starting = new WeakSet();
        Worker.prototype.start = async function startInPlace(...args) {
            // A provider from the options of the Worker does not go through setWorkspaceProvider.
            addSandboxSupport(this._workspaceProvider);
            const ours = !hasProvider(this.toolsSandboxRegistry);
            if (ours) this.registerToolsSandboxProvider(provider);
            // The temporary folder of the test, for the sessions without a folder in the files of sharedFolder (place-pass-files.json).
            const path = process.env.PS_TEST_PLACE_FOLDER;
            if (ours && path && !this._workspaceProvider) {
                const folders = (await import("../../../dist/index.js")).createBuiltInWorkspaceProvider([{ name: "place", path: dirname(path) }]);
                this.setWorkspaceProvider(Object.assign(folders, { defaultFolders: () => ({ home: { name: "home", root: "place", folder: basename(path) } }) }));
            }
            registry ??= this._toolsSandboxProviders;
            starting.add(this);
            try { await start.apply(this, args); } finally { starting.delete(this); }
            if (ours) await startCleanup(this);
        };
        for (const name of ["stop", "gracefulShutdown"]) {
            const original = Worker.prototype[name];
            Worker.prototype[name] = async function stopInPlace(...args) {
                // Without a driver, stop() begins at once, as in the product.
                if (cleanups.has(this)) await stopCleanup(this);
                return original.apply(this, args);
            };
        }
        Worker.prototype.registerTools = function registerToolsInPlace(tools) {
            if (!starting.has(this)) trust(tools);
            return registerTools.call(this, tools);
        };
        Worker.prototype.setSessionConfig = function setSessionConfigInPlace(sessionId, config) {
            trust(config?.tools);
            return setSessionConfig.call(this, sessionId, config);
        };
    },
    PilotSwarmClient(Client) {
        registerBeforeStart(Client, "_toolsSandboxProviders");
        const { createSession } = Client.prototype;
        // The default place is for sessions with an owner. A sub-agent has the owner of its root.
        Client.prototype.createSession = function createSessionForPlace(config) {
            const needsOwner = !config?.owner && isRoot(config) && config?.toolsSandbox === undefined;
            return createSession.call(this, needsOwner ? { ...config, owner: { ...OWNER } } : config);
        };
    },
    PilotSwarmManagementClient(Client) {
        registerBeforeStart(Client, "_toolsSandboxProviderRegistry");
        for (const name of ["completeSession", "cancelSession", "deleteSession"]) {
            const original = Client.prototype[name];
            Client.prototype[name] = async function endSessionInPlace(sessionId, ...args) {
                const sandbox = (await this._catalog.getSession(sessionId).catch(() => null))?.toolsSandbox;
                const result = await original.call(this, sessionId, ...args);
                await commandsEnd(this._catalog, sessionId, name === "deleteSession" && sandbox?.kind === "dedicated" ? sandbox.sandboxId : null);
                return result;
            };
        }
    },
};

/** A client closes its registry in the constructor, so an open one of the same class takes its place. */
function registerBeforeStart(Client, field) {
    // A portal starts its client on the storage of its management client (_startOnShared).
    for (const start of ["start", "_startOnShared"].filter((name) => name in Client.prototype)) {
        const original = Client.prototype[start];
        Client.prototype[start] = async function startInPlace(...args) {
            if (!hasProvider(this[field])) {
                const registry = new this[field].constructor();
                registry.register(provider);
                registry.freeze();
                this[field] = registry;
            }
            return original.apply(this, args);
        };
    }
}

export const adapt = (name, Class) => adapters[name](Class);
