/** The private storage of a sandbox provider in the database: the rules of the suite, two processes, and the start of a Worker, a portal and a client. */
import "../helpers/tools-sandbox-on.js";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { PgSessionCatalog, PilotSwarmClient, PilotSwarmManagementClient, PilotSwarmWorker, openToolsSandboxProviderStorage } from "../../dist/index.js";
import { runExtensionStorageConformanceSuite } from "../../dist/testing/index.js";
import { FIXTURE_QUALIFIED_MODEL, registerScriptedProvider } from "../helpers/scripted-workers.js";
import { NodeSdkTransport } from "../../../app/host/src/node-sdk-transport.js";

const getEnv = useSuiteEnv(import.meta.url);
const catalogs = new Map();
/** One catalog for each name: they stand for the processes of a deployment. Each test has a schema of its own. */
const catalogOf = async (process) => {
    const key = `${getEnv().cmsSchema} ${process}`;
    if (!catalogs.has(key)) {
        const catalog = await PgSessionCatalog.create(getEnv().store, getEnv().cmsSchema);
        await catalog.initialize();
        catalogs.set(key, catalog);
    }
    return catalogs.get(key);
};
afterEach(async () => {
    for (const catalog of catalogs.values()) {
        await catalog.closeExtensionStorage();
        await catalog.close();
    }
    catalogs.clear();
});

runExtensionStorageConformanceSuite("PostgreSQL", async (extension) => (await catalogOf("a")).openExtensionStorage(extension), { it: (title, body) => it(title, { timeout: 60_000 }, body) });

it("two processes see the same entries, and one of them wins", async () => {
    const [a, b] = [(await catalogOf("a")).openExtensionStorage("two"), (await catalogOf("b")).openExtensionStorage("two")];
    const takes = await Promise.all([a, b, a, b, a, b].map((storage, i) => storage.commit({ check: [{ key: "lock", version: null }], put: [{ key: "lock", value: i, expiresInMs: 60_000 }] })));
    const [won] = takes.filter(({ ok }) => ok);
    expect(takes.filter(({ ok }) => ok).length).toBe(1);
    expect((await b.get("lock")).version).toBe(won.version);
    expect(await a.get("lock")).toEqual(await b.get("lock"));
});

it("a commit that waited for its keys uses the time after the wait", async () => {
    const catalog = await catalogOf("a");
    const storage = catalog.openExtensionStorage("waits");
    const { version } = await storage.commit({ put: [{ key: "lock", value: 1, expiresInMs: 1_500 }] });
    const other = await catalog.pool.connect();
    try {
        await other.query("BEGIN");
        await other.query(`SELECT "${getEnv().cmsSchema}".cms_extension_storage_commit('waits', '{}', '{}', '{work}', '{1}', '{null}', '{}', '{}', '{}')`);
        const late = storage.commit({ check: [{ key: "lock", version }], put: [{ key: "work", value: 2 }] });
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        await other.query("ROLLBACK");
        expect(await late).toEqual({ ok: false, failed: ["lock"] });
    } finally {
        other.release();
    }
});

/** Commit A checks a lock and extends it, but stops between the two, at a row that another connection holds. */
async function stoppedBeforeExtend(extension, meanwhile) {
    const catalog = await catalogOf("a");
    const table = `"${getEnv().cmsSchema}".extension_storage`;
    const [a, b] = [catalog.openExtensionStorage(extension), (await catalogOf("b")).openExtensionStorage(extension)];
    await a.commit({ put: [{ key: "work", value: 1 }] });
    const { version } = await a.commit({ put: [{ key: "lock", value: 1, expiresInMs: 1_500 }] });
    const other = await catalog.pool.connect();
    try {
        await other.query("BEGIN");
        await other.query(`SELECT 1 FROM ${table} WHERE extension = $1 AND key = 'work' FOR UPDATE`, [extension]);
        const commit = a.commit({ check: [{ key: "lock", version }], put: [{ key: "work", value: 2 }], extend: [{ key: "lock", expiresInMs: 60_000 }] }).catch((error) => error);
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        await meanwhile({ b, query: (sql) => catalog.pool.query(sql.replaceAll("$T", table), [extension]) });
        await other.query("ROLLBACK");
        return { result: await commit, lock: await b.get("lock"), work: await b.get("work"), version };
    } finally {
        other.release();
    }
}

it("the clean-up of another commit does not take a lock away that is just extended", async () => {
    const { result, lock, work, version } = await stoppedBeforeExtend("late", async ({ b }) => {
        expect((await b.commit({ put: [{ key: "else", value: 1 }] })).ok).toBe(true);
    });
    expect(result.ok).toBe(true);
    expect(lock?.version).toBe(version);
    expect(work.value).toBe(2);
});

it("a commit writes nothing if an entry that it must extend is gone", async () => {
    const { result, lock, work } = await stoppedBeforeExtend("gone", async ({ query }) => await query("DELETE FROM $T WHERE extension = $1 AND key = 'lock'"));
    expect(result).toMatchObject({ code: "PROVIDER_UNAVAILABLE", retryable: true });
    expect(lock).toBe(null);
    expect(work.value).toBe(1);
});

it("each commit removes up to 100 entries that ended more than a minute ago", async () => {
    const catalog = await catalogOf("a");
    const table = `"${getEnv().cmsSchema}".extension_storage`;
    const storage = catalog.openExtensionStorage("ends");
    await catalog.pool.query(`INSERT INTO ${table} (extension, key, value, version, expires_at)
        SELECT e, 'old/' || i, '1'::json, i, now() - interval '61 seconds' FROM generate_series(1, 150) i, unnest(ARRAY['ends', 'other']) e
        UNION ALL SELECT 'ends', 'just-ended', '1'::json, 1, now() - interval '30 seconds'`);
    const left = async () => (await catalog.pool.query(`SELECT extension, count(*)::int AS n FROM ${table} GROUP BY 1 ORDER BY 1`)).rows.map(({ n }) => n);
    await storage.commit({ put: [{ key: "new", value: 1 }] });
    expect(await left()).toEqual([52, 150]);
    await storage.commit({ delete: ["never-there"] });
    expect(await left()).toEqual([2, 150]);
    expect((await storage.list("")).map(({ key }) => key)).toEqual(["new"]);
});

it("an error of the database says that nobody knows, and names no detail of it", async () => {
    const catalog = await PgSessionCatalog.create(getEnv().store, `ps_test_never_${randomUUID().slice(0, 8)}`);
    try {
        await expect(catalog.openExtensionStorage("x").get("k")).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE", retryable: true, message: expect.stringContaining("no storage for extensions yet") });
    } finally {
        await catalog.closeExtensionStorage();
        await catalog.close();
    }
});

it("a Worker, a portal and a client call init after the tables are there and before listProfiles, with the same storage", { timeout: 120_000 }, async () => {
    const env = getEnv();
    const calls = [];
    const providerOf = (process) => ({
        id: "test-provider",
        init: async ({ storage }) => {
            calls.push(`${process} init`);
            const { ok } = await storage.commit({ check: [{ key: "first", version: null }], put: [{ key: "first", value: process }] });
            calls.push(`${process} ${ok ? "wrote" : `read ${(await storage.get("first")).value}`}`);
        },
        listProfiles: async () => { calls.push(`${process} listProfiles`); return []; },
        acquire: async () => { throw new Error("not used"); }, releaseSession: async () => {}, stop: async () => {}, release: async () => {},
    });
    const options = (process) => ({ store: env.store, duroxideSchema: env.duroxideSchema, cmsSchema: env.cmsSchema, factsSchema: env.factsSchema, toolsSandboxProviders: [providerOf(process)] });
    const worker = new PilotSwarmWorker({ ...options("worker"), githubToken: "synthetic", sessionStateDir: env.sessionStateDir, disableManagementAgents: true, workerNodeId: "storage-test" });
    const portal = new PilotSwarmManagementClient(options("portal"));
    const client = new PilotSwarmClient(options("client"));
    try {
        for (const process of [worker, portal, client]) await process.start();
        for (const [process, second] of [["worker", "wrote"], ["portal", "read worker"], ["client", "read worker"]]) {
            const own = calls.filter((call) => call.startsWith(`${process} `));
            expect(own.slice(0, 2)).toEqual([`${process} init`, `${process} ${second}`]);
            expect(own.filter((call) => call.endsWith(" init")).length).toBe(1);
        }
        const script = await openToolsSandboxProviderStorage({ databaseUrl: env.store, cmsSchema: env.cmsSchema, providerId: "test-provider" });
        try {
            expect((await script.storage.get("first")).value).toBe("worker");
        } finally {
            await script.close();
        }
    } finally {
        for (const process of [client, portal, worker]) await process.stop();
    }
});

it("the portal makes a Dedicated session with a provider that has init, and calls init once", { timeout: 120_000 }, async () => {
    const env = getEnv();
    let inits = 0;
    const provider = {
        id: "portal-provider",
        init: async ({ storage }) => {
            inits += 1;
            await storage.commit({ put: [{ key: "k", value: 1 }] });
        },
        listProfiles: async () => [{ profileId: "linux", revision: "r1", label: "Linux", accessSummary: "isolated", modes: ["dedicated"], available: true, programs: ["bash"], supportsBackground: false }],
        getExecutorCapabilities: async () => ({ tools: [], builtInTools: [] }),
        acquire: async () => { throw new Error("not used"); }, releaseSession: async () => {}, stop: async () => {}, release: async () => {},
    };
    const modelProvidersPath = await registerScriptedProvider(env, "http://127.0.0.1:9");
    const transport = new NodeSdkTransport({ modelProvidersPath, store: env.store, mode: "remote", cmsSchema: env.cmsSchema, duroxideSchema: env.duroxideSchema, factsSchema: env.factsSchema, toolsSandboxProviders: [provider] });
    try {
        await transport.start();
        const session = await transport.createSession({ model: FIXTURE_QUALIFIED_MODEL, owner: { provider: "dev", subject: "alice" }, toolsSandbox: { kind: "dedicated", profileId: "linux" } });
        expect(session.toolsSandbox).toMatchObject({ kind: "dedicated", profileId: "linux" });
        expect(inits).toBe(1);
    } finally {
        await transport.stop();
    }
});
