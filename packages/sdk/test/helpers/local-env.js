/**
 * Local test environment configuration.
 *
 * Provides schema isolation, temp directories, and database connectivity
 * for the local integration test suite.
 *
 * Requires PostgreSQL running locally (see docs/developer/contributing/local-integration-test-plan.md).
 */

import { mkdirSync, rmSync, existsSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll } from "vitest";
import { createTempSessionLayout } from "./temp-session-layout.js";
import { resolveStorageConfig, getRuntimeStorageProvider, createFactStoreForUrl, isEnhancedFactStore, initializeNewStore } from "../../src/index.ts";
import { timeScaleFor, timeScaler } from "./time-scale.js";
import { runFactsMigrations } from "../../src/facts-migrator.ts";
import { cleanupConnectPolicy, connectWithRetry, createRefCounted, probeIntervalFor, startConnectionProbe } from "./hdb-connectivity.js";

// ─── Constants ───────────────────────────────────────────────────

const DEFAULT_LOCAL_DATABASE_URL = "postgresql://postgres:postgres@localhost:5432/pilotswarm";

function looksLocalDatabaseUrl(value) {
    return /@(localhost|127\.0\.0\.1)(:\d+)?\//i.test(String(value || ""));
}

/** The URL with its password hidden, for error messages and logs. */
function withoutPassword(url) {
    try {
        const parsed = new URL(url);
        if (parsed.password) parsed.password = "***";
        return parsed.toString();
    } catch {
        return "(a database URL that does not parse)";
    }
}

function resolveDatabaseUrl() {
    if (process.env.PS_TEST_DATABASE_URL) return process.env.PS_TEST_DATABASE_URL;
    if (process.env.TEST_DATABASE_URL) return process.env.TEST_DATABASE_URL;

    const configured = process.env.DATABASE_URL;
    if (configured && looksLocalDatabaseUrl(configured)) return configured;

    return DEFAULT_LOCAL_DATABASE_URL;
}

const DATABASE_URL = resolveDatabaseUrl();
const TIMEOUT = 180_000;

/** The runtime storage provider the suite runs on ("postgres" or "horizondb"). */
export const TEST_RUNTIME_PROVIDER = resolveStorageConfig({ options: { store: DATABASE_URL } }).runtime.provider;
/**
 * Fixed waits and limits of a test, scaled for the suite's database (CI run 114: HorizonDB about 10 times slower than
 * local PostgreSQL; PS_TEST_TIME_SCALE overrides): `testTime.ms(30_000)`, `testTime.seconds(2)`, `testTime.scale`.
 */
export const testTime = timeScaler(timeScaleFor(TEST_RUNTIME_PROVIDER));
const TEST_SCHEMA_PREFIX = "ps_test";

/** A cleanup client's connect: bounded and retried once on HorizonDB, one plain attempt on PostgreSQL. */
async function connectCleanupClient(connectionString, label) {
    const pg = await import("pg");
    return connectWithRetry({
        label,
        policy: cleanupConnectPolicy(TEST_RUNTIME_PROVIDER),
        createClient: connectionTimeoutMillis => new pg.default.Client(
            connectionTimeoutMillis ? { connectionString, connectionTimeoutMillis } : { connectionString }),
    });
}

/** HorizonDB runs only: one probe per test process, started with the first test environment and stopped with the last. */
const connectionProbe = createRefCounted(() => startConnectionProbe({
    label: `pid=${process.pid}`,
    intervalMs: probeIntervalFor(TEST_RUNTIME_PROVIDER),
    createClient: async connectionTimeoutMillis => {
        const pg = await import("pg");
        return new pg.default.Client({ connectionString: DATABASE_URL, connectionTimeoutMillis });
    },
}));

// ─── Schema Isolation ────────────────────────────────────────────

/**
 * Generate a unique schema name for test isolation.
 *
 * Format: `<prefix>_it_<timestamp>_<random>`
 * This prevents cross-test pollution.
 */
function sanitizeSuiteLabel(label) {
    return String(label || "test")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "_")
        .replace(/^_+|_+$/g, "")
        .slice(0, 20) || "test";
}

function uniqueSchemaName(kind, suiteName, runId) {
    const suite = sanitizeSuiteLabel(suiteName);
    return `${TEST_SCHEMA_PREFIX}_${kind}_${suite}_${runId}`;
}

function moduleSuiteLabel(moduleUrl) {
    const filePath = fileURLToPath(moduleUrl);
    return basename(filePath)
        .replace(/\.test\.js$/, "")
        .replace(/\.js$/, "");
}

async function dropTestSchemas({ duroxideSchema, cmsSchema, factsSchema }) {
    const enhancedUrl = enhancedFactStoreUrl();
    if (enhancedUrl) {
        // Cancel this per-test schema's durable embed loops BEFORE dropping the
        // schema. The loops live in pg_durable's `df` schema and survive a
        // facts-schema drop, so a bare DROP SCHEMA orphans them — they keep firing
        // against a missing table and pile up in the cluster's scheduler.
        // stopEmbedder() cancels the batch + retry + legacy loops; constructing
        // via createFactStoreForUrl does NOT initialize(), so it won't re-start
        // the loop we are trying to stop.
        try {
            const enhancedStore = await createFactStoreForUrl(enhancedUrl, factsSchema, { provider: "horizon" });
            try {
                if (isEnhancedFactStore(enhancedStore)) await enhancedStore.stopEmbedder("test cleanup");
            } finally {
                await enhancedStore.close?.();
            }
        } catch {
            // pg_durable / df schema absent, or provider unavailable — nothing to cancel.
        }

    }
    const client = await connectCleanupClient(DATABASE_URL, "schema cleanup");
    try {
        await client.query(`DROP SCHEMA IF EXISTS "${duroxideSchema}" CASCADE`);
        await client.query(`DROP SCHEMA IF EXISTS "${cmsSchema}" CASCADE`);
        await client.query(`DROP SCHEMA IF EXISTS "${factsSchema}" CASCADE`);
    } finally {
        try { await client.end(); } catch {}
    }

    if (enhancedUrl && enhancedUrl !== DATABASE_URL) {
        const horizonClient = await connectCleanupClient(normalizeHorizonDbUrl(enhancedUrl), "facts schema cleanup");
        try {
            await horizonClient.query(`DROP SCHEMA IF EXISTS "${factsSchema}" CASCADE`);
        } finally {
            try { await horizonClient.end(); } catch {}
        }
    }
}

// Raw pg clients (unlike the HorizonDB provider) need uselibpqcompat so that
// `sslmode=require` does not get treated as verify-full against the preview
// cluster's self-signed chain.
function normalizeHorizonDbUrl(raw) {
    if (!raw) return raw;
    if (!/[?&]sslmode=/i.test(raw)) return raw;
    if (/[?&]uselibpqcompat=/i.test(raw)) return raw;
    return raw + (raw.includes("?") ? "&" : "?") + "uselibpqcompat=true";
}

// Enhanced facts may share the runtime database in full-HDB mode. Always
// stop durable embedding loops before dropping their schema, on either layout.
function enhancedFactStoreUrl() {
    const runtime = resolveStorageConfig({ options: { store: DATABASE_URL } }).runtime;
    const provider = getRuntimeStorageProvider(runtime.provider);
    if (!provider.capabilities?.enhancedFactStore) return undefined;
    const url = runtime.factStoreUrl;
    return url ?? runtime.url;
}

// ─── Store initialization ────────────────────────────────────────

/**
 * Create a test's stores the way a deployment creates a new store: the store initializer (plain CREATE SCHEMA per
 * schema, then the current generation). Runtime start never creates or migrates a store, so a test schema must be
 * initialized before a worker, client or catalog opens it. With a HorizonDB runtime the facts store manages its own
 * schema and is left out.
 */
export async function initializeTestStores({ cmsSchema, factsSchema, duroxideSchema, store = DATABASE_URL }) {
    const pgFacts = TEST_RUNTIME_PROVIDER === "postgres";
    return initializeNewStore({
        cms: { connectionString: store, schema: cmsSchema },
        facts: pgFacts && factsSchema ? { connectionString: store, schema: factsSchema } : null,
        queue: { connectionString: store, schema: duroxideSchema },
    });
}

/**
 * A test's own session catalog schema (and, when named, its facts schema), created as a new store by the store
 * initializer; runtime start refuses an absent or empty schema. The schema must not exist yet.
 */
export async function initializeTestCatalogSchema(cmsSchema, { factsSchema = null, store = DATABASE_URL } = {}) {
    return initializeNewStore({
        cms: { connectionString: store, schema: cmsSchema },
        facts: factsSchema ? { connectionString: store, schema: factsSchema } : null,
        queue: null,
    });
}

/**
 * A test's own session catalog schema, created by the store initializer when it does not exist yet (a test that opens
 * the same schema again, as a restart does, finds it). Test-only convenience: runtime never creates a store.
 */
export async function ensureTestCatalogSchema(cmsSchema, { store = DATABASE_URL } = {}) {
    const client = await connectCleanupClient(store, "schema probe");
    let exists;
    try {
        exists = (await client.query("SELECT 1 FROM pg_namespace WHERE nspname = $1", [cmsSchema])).rows.length === 1;
    } finally {
        try { await client.end(); } catch {}
    }
    if (!exists) await initializeTestCatalogSchema(cmsSchema, { store });
}

/**
 * A test's own PostgreSQL facts schema, installed when it does not exist yet (plain CREATE SCHEMA, then this build's
 * facts migrations). Test-only: a deployment's facts store comes from the store initializer with its catalog.
 */
export async function ensureTestFactsSchema(factsSchema, { store = DATABASE_URL } = {}) {
    const pg = await import("pg");
    const pool = new pg.default.Pool({ connectionString: store, max: 1 });
    try {
        const exists = (await pool.query("SELECT 1 FROM pg_namespace WHERE nspname = $1", [factsSchema])).rows.length === 1;
        if (exists) return;
        await pool.query(`CREATE SCHEMA "${factsSchema.replace(/"/g, '""')}"`);
        await runFactsMigrations(pool, factsSchema);
    } finally {
        await pool.end();
    }
}

/**
 * A fingerprint of a test's schemas: their objects (catalog rows and their versions) and, per table, the row count and
 * the newest row version, plus sequence positions, and each schema's owner, privileges and default privileges (a
 * grant on the schema itself changes no object row). Equal fingerprints mean a test left the stores as initialized,
 * so the next test reuses them instead of dropping and initializing again.
 */
const FINGERPRINT_SQL = `
WITH ns AS MATERIALIZED (SELECT oid, nspname FROM pg_namespace WHERE nspname = ANY($1::text[]))
SELECT
  (SELECT string_agg(nspname, ',' ORDER BY nspname) FROM ns) AS schemas,
  (SELECT string_agg(n.nspname || ':' || n.nspowner::text || ':' || COALESCE(n.nspacl::text, '-'), ',' ORDER BY n.nspname)
     FROM pg_namespace n JOIN ns ON ns.oid = n.oid) AS nsacl,
  (SELECT string_agg(ns.nspname || ':' || d.defaclrole::text || ':' || d.defaclobjtype::text || ':' || COALESCE(d.defaclacl::text, '-'), ','
          ORDER BY 1) FROM pg_default_acl d JOIN ns ON ns.oid = d.defaclnamespace) AS defacl,
  (SELECT count(*) || '/' || COALESCE(max(c.xmin::text::bigint), 0) FROM pg_class c JOIN ns ON ns.oid = c.relnamespace) AS rels,
  (SELECT count(*) || '/' || COALESCE(max(p.xmin::text::bigint), 0) FROM pg_proc p JOIN ns ON ns.oid = p.pronamespace) AS procs,
  (SELECT count(*) || '/' || COALESCE(max(k.xmin::text::bigint), 0) FROM pg_constraint k JOIN ns ON ns.oid = k.connamespace) AS cons,
  (SELECT count(*) || '/' || COALESCE(max(g.xmin::text::bigint), 0) FROM pg_trigger g JOIN pg_class c ON c.oid = g.tgrelid JOIN ns ON ns.oid = c.relnamespace) AS trigs,
  (SELECT count(*) || '/' || COALESCE(max(a.xmin::text::bigint), 0) FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN ns ON ns.oid = c.relnamespace) AS atts,
  (SELECT string_agg(s.schemaname || '.' || s.sequencename || '=' || COALESCE(s.last_value::text, '-'), ',' ORDER BY 1)
     FROM pg_sequences s WHERE s.schemaname = ANY($1::text[])) AS seqs,
  (SELECT string_agg(ns.nspname || '.' || c.relname || '=' || (xpath('/row/f/text()', query_to_xml(format(
          'SELECT count(*)::text || ''/'' || COALESCE(max(xmin::text::bigint), 0)::text AS f FROM %I.%I', ns.nspname, c.relname),
          false, true, '')))[1]::text, ',' ORDER BY ns.nspname, c.relname)
     FROM pg_class c JOIN ns ON ns.oid = c.relnamespace WHERE c.relkind IN ('r', 'p')) AS data`;

async function storesFingerprint({ duroxideSchema, cmsSchema, factsSchema }) {
    const client = await connectCleanupClient(DATABASE_URL, "schema fingerprint");
    try {
        const { rows: [row] } = await client.query(FINGERPRINT_SQL, [[duroxideSchema, cmsSchema, factsSchema]]);
        return JSON.stringify(row);
    } finally {
        try { await client.end(); } catch {}
    }
}

/** The environments of this process, by the schema of their catalog: resolves when their stores are initialized. */
const environments = new Map();
export const testStoresReady = (cmsSchema) => environments.get(cmsSchema)?.();

// ─── Test Environment ────────────────────────────────────────────

/**
 * Create an isolated test environment.
 *
 * Returns a context with unique schemas, a temp session-state directory,
 * and the DATABASE_URL for use with PilotSwarmClient/Worker.
 *
 * Call `env.cleanup()` when done to remove temp files and drop schemas.
 */
export function createTestEnv(suiteName = "test") {
    const runId = randomBytes(4).toString("hex");
    const duroxideSchema = uniqueSchemaName("duroxide", suiteName, runId);
    const cmsSchema = uniqueSchemaName("cms", suiteName, runId);
    const factsSchema = uniqueSchemaName("facts", suiteName, runId);
    const tempLayout = createTempSessionLayout(`pilotswarm-test-${runId}-`);
    if (probeIntervalFor(TEST_RUNTIME_PROVIDER) > 0) connectionProbe.acquire();
    let probeReleased = false;
    const { baseDir, sessionStateDir } = tempLayout;

    // Create temp directory
    mkdirSync(sessionStateDir, { recursive: true });

    // A just-killed worker can still be flushing files into the tree while
    // the recursive delete walks it, so rmSync races fresh entries and dies
    // with ENOTEMPTY (observed in the fault-injection kill suites). rmSync's
    // built-in linear-backoff retries cover one racing write; the outer loop
    // (with a pause for the dying process to exit) covers a writer that
    // outlives a single retry budget.
    async function removeDirWithRetries(dir) {
        for (let attempt = 0; ; attempt += 1) {
            try {
                rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
                return;
            } catch (err) {
                if (attempt >= 4) throw err;
                await new Promise((resolve) => setTimeout(resolve, 150 * (attempt + 1)));
            }
        }
    }

    // The stores are initialized at once (runtime start never creates them); ready() waits for that. A reset drops and
    // initializes them again only when the test changed them (fingerprint), so a test that never touched them is cheap.
    const schemas = { duroxideSchema, cmsSchema, factsSchema };
    const reusable = !enhancedFactStoreUrl();
    let initialized = null;
    let fingerprint = null;
    const initialize = () => (initialized = (async () => {
        await initializeTestStores(schemas);
        fingerprint = reusable ? await storesFingerprint(schemas) : null;
    })());
    initialize().catch(() => {});
    environments.set(cmsSchema, () => initialized);

    async function reset({ final = false } = {}) {
        if (existsSync(baseDir)) {
            await removeDirWithRetries(baseDir);
        }
        mkdirSync(sessionStateDir, { recursive: true });

        await initialized?.catch(() => {});
        if (!final && fingerprint !== null) {
            try {
                if (await storesFingerprint(schemas) === fingerprint) return;
            } catch {}
        }
        try {
            await dropTestSchemas(schemas);
        } catch (err) {
            console.warn(`  ⚠️  Schema cleanup warning: ${err.message}`);
        }
        fingerprint = null;
        if (!final) await initialize();
    }

    return {
        store: DATABASE_URL,
        duroxideSchema,
        cmsSchema,
        factsSchema,
        baseDir,
        sessionStateDir,
        timeout: TIMEOUT,
        runId,
        reset,
        /** Resolves once the stores are initialized (the store initializer); throws if that failed. */
        ready: () => initialized,

        /** Drop schemas and remove temp files. */
        async cleanup() {
            try {
                await reset({ final: true });
                tempLayout.cleanup();
            } finally {
                if (!probeReleased && probeIntervalFor(TEST_RUNTIME_PROVIDER) > 0) {
                    probeReleased = true;
                    await connectionProbe.release();
                }
            }
        },
    };
}

/**
 * Suite-scoped environment helper.
 *
 * Creates one randomized schema set per test file, resets it after each test,
 * and drops it when the suite finishes.
 */
export function useSuiteEnv(moduleUrl, suiteName) {
    const label = suiteName ?? moduleSuiteLabel(moduleUrl);
    let env = null;

    beforeAll(async () => {
        env = createTestEnv(label);
        await env.ready();
    });

    afterEach(async () => {
        if (env) await env.reset();
    });

    afterAll(async () => {
        if (env) {
            await env.cleanup();
            env = null;
        }
    });

    return () => {
        if (!env) {
            throw new Error(`Suite env not initialized for ${label}`);
        }
        return env;
    };
}

/**
 * Preflight check: ensure PostgreSQL is reachable and at least one LLM provider is configured.
 */
export async function preflightChecks() {
    const { loadModelProviders } = await import("pilotswarm-sdk");
    const registry = loadModelProviders();
    if (!process.env.GITHUB_TOKEN && (!registry || registry.allModels.length === 0)) {
        throw new Error(
            "No LLM provider available. Set GITHUB_TOKEN or configure .model_providers.json with valid API keys.",
        );
    }

    // GitHub providers stay in the registry even without a credential (per-user
    // keys can arrive later from CMS), so the check above passes while every
    // live turn would fail with "GitHub Copilot key not configured" and burn
    // the full sendAndWait timeout. Fail fast with the real cause instead.
    const resolvedDefault = registry?.resolve?.();
    if (resolvedDefault?.type === "github" && !resolvedDefault.githubToken && !process.env.GITHUB_TOKEN) {
        throw new Error(
            `Default test model "${registry.defaultModel}" is GitHub Copilot-backed but GITHUB_TOKEN is not set. ` +
            `Export it first, e.g.: export GITHUB_TOKEN=$(gh auth token)`,
        );
    }

    const pg = await import("pg");
    const client = new pg.default.Client({
        connectionString: DATABASE_URL,
        connectionTimeoutMillis: 4000,
    });
    try {
        await client.connect();
        await client.query("SELECT 1");
    } catch (err) {
        throw new Error(
            `PostgreSQL is not reachable at ${withoutPassword(DATABASE_URL)} (${err.message}). ` +
            `Start Postgres first: docker run --rm -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=pilotswarm -p 5432:5432 postgres:16`,
        );
    } finally {
        try { await client.end(); } catch {}
    }
}

export { DATABASE_URL, TEST_SCHEMA_PREFIX, TIMEOUT };
