import { describe, it, expect } from "vitest";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { useSuiteEnv, ensureTestCatalogSchema } from "../helpers/local-env.js";
import {
    PgSessionCatalog,
    WORKER_CAPABILITY_TOOLS_SANDBOX_PROVIDERS_KEY,
} from "../../src/cms.ts";
import { systemAgentUUID, systemChildAgentUUID } from "../../src/agent-loader.ts";
import {
    SANDBOX_MANAGER_AGENT_ID,
    TOOLS_SANDBOX_CLEANUP_DESCRIPTOR,
    TOOLS_SANDBOX_CLEANUP_REF,
    SystemWorkflowAssetError,
} from "../../src/workflow/system-workflows.ts";
import {
    ToolsSandboxError,
    ToolsSandboxProviderError,
} from "../../src/tools-sandbox.ts";
import {
    TOOLS_SANDBOX_CLEANUP_SANITIZED_ERROR_CODES,
    ToolsSandboxCleanupSanitizedError,
    sanitizeToolsSandboxCleanupError,
    sanitizeToolsSandboxCleanupErrorCode,
    toToolsSandboxCleanupSanitizedError,
} from "../../src/tools-sandbox-cleanup-sanitize.ts";
import {
    SANDBOX_MANAGER_SESSION_ID,
    TOOLS_SANDBOX_CLEANUP_STATUS_TOOL_NAME,
    assertSandboxManagerCaller,
    createToolsSandboxCleanupManagerTools,
    createToolsSandboxCleanupStatusTool,
    formatOpenReleasesOver5mWarning,
    isSandboxManagerCaller,
    readToolsSandboxCleanupStatus,
    resolveSandboxManagerSessionId,
} from "../../src/tools-sandbox-cleanup-manager-tools.ts";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 120_000;

const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;

function qId(schema) {
    return `"${String(schema).replace(/"/g, '""')}"`;
}

function pgPoolConfig(connectionString) {
    const parsed = new URL(connectionString);
    const sslMode = (parsed.searchParams.get("sslmode") ?? "").toLowerCase();
    const relaxSsl = sslMode === "require" || sslMode === "prefer";
    if (relaxSsl) parsed.searchParams.delete("sslmode");
    return {
        connectionString: parsed.toString(),
        max: 6,
        ...(relaxSsl ? { ssl: { rejectUnauthorized: false } } : {}),
    };
}

async function createIsolatedCatalog(prefix) {
    const schema = `${prefix}_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
    await ensureTestCatalogSchema(schema, { store: getEnv().store });
    const catalog = await PgSessionCatalog.create(getEnv().store, schema);
    await catalog.initialize();
    const pool = new pg.Pool(pgPoolConfig(getEnv().store));
    return {
        schema,
        catalog,
        pool,
        async cleanup() {
            await catalog.close().catch(() => {});
            await pool.query(`DROP SCHEMA IF EXISTS ${qId(schema)} CASCADE`).catch(() => {});
            await pool.end().catch(() => {});
        },
    };
}

async function seedMarkedRun(pool, schema, opts) {
    const s = qId(schema);
    const runId = opts.runId ?? randomUUID();
    const wfSessionId = opts.workflowSessionId ?? randomUUID();
    const parentSessionId = opts.parentSessionId ?? SANDBOX_MANAGER_SESSION_ID;
    const ref = opts.ref ?? TOOLS_SANDBOX_CLEANUP_REF;
    const version = opts.version ?? TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version;
    const sha256 = opts.sha256 ?? TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256;
    const lifetimeId = opts.lifetimeId ?? `life-${randomUUID()}`;
    const status = opts.status ?? "running";
    const pausedFrom = opts.pausedFrom ?? null;
    const createdAt = opts.createdAt ?? new Date("2026-12-19T04:00:00.000Z");

    await pool.query(
        `INSERT INTO ${s}.sessions (session_id, parent_session_id, is_system, session_kind, system_ref, state)
         VALUES ($1, $2, FALSE, 'workflow', $3, 'running')`,
        [wfSessionId, parentSessionId, ref],
    );
    await pool.query(
        `INSERT INTO ${s}.workflow_definitions
            (workflow_session_id, parent_session_id, api_version, semver, state, current_revision,
             published_revision, published_yaml_sha256, published_ir_sha256, published_at, notify_parent)
         VALUES ($1, $2, 'pilotswarm.dev/v1', $3, 'published', 1, 1, $4, 'ir-sha-test', $5, TRUE)`,
        [wfSessionId, parentSessionId, version, sha256, createdAt],
    );
    await pool.query(
        `INSERT INTO ${s}.workflow_revisions
            (workflow_session_id, revision, yaml, yaml_sha256, valid, diagnostics, name, semver, ir, ir_sha256, actor)
         VALUES ($1, 1, 'apiVersion: pilotswarm.dev/v1', $2, TRUE, '[]', 'tools-sandbox-cleanup', $3, '{}', 'ir-sha-test', '{"kind":"system"}')`,
        [wfSessionId, sha256, version],
    );
    await pool.query(
        `INSERT INTO ${s}.workflow_runs (
            run_id, workflow_session_id, mode, revision, yaml_sha256, ir_sha256,
            inputs, controller_instance_id, start_operation_id, status, paused_from,
            kv, kv_revision,
            system_ref, system_version, system_yaml_sha256, system_manager_lifetime_id,
            created_at, updated_at, finished_at
         ) VALUES (
            $1, $2, 'live', 1, $3, $4,
            '{}'::jsonb, $5, $6, $7, $8,
            '{}'::jsonb, 1,
            $9, $10, $11, $12,
            $13, $13, $14
         )`,
        [
            runId,
            wfSessionId,
            sha256,
            "ir-sha-test",
            `session-${wfSessionId}`,
            `op-${runId}`,
            status,
            pausedFrom,
            ref,
            version,
            sha256,
            lifetimeId,
            createdAt,
            ["completed", "failed", "cancelled", "stopped"].includes(status) ? createdAt : null,
        ],
    );
    return { runId, workflowSessionId: wfSessionId, controllerInstanceId: `session-${wfSessionId}` };
}

async function readLatestMarkedRunFromPg(pool, schema, ref) {
    const s = qId(schema);
    const { rows } = await pool.query(
        `SELECT status, paused_from, system_version, system_manager_lifetime_id, controller_instance_id, created_at
           FROM ${s}.workflow_runs
          WHERE system_ref = $1
          ORDER BY created_at DESC, run_id DESC
          LIMIT 1`,
        [ref],
    );
    if (rows.length === 0) return null;
    const r = rows[0];
    return {
        status: r.status,
        pausedFrom: r.paused_from ?? null,
        version: String(r.system_version),
        startedAt: new Date(r.created_at),
        controllerInstanceId: r.controller_instance_id ?? null,
        managerLifetimeId: r.system_manager_lifetime_id ?? null,
    };
}

describe("T16: ToolsSandbox cleanup payload sanitizer", () => {
    const SECRET_UUID = "550e8400-e29b-41d4-a716-446655440000";
    const SECRET_TOKENS = [
        SECRET_UUID,
        "session-secret-123",
        "run-secret-456",
        "sbx-secret-789",
        "alloc-secret-321",
        "Alice Smith",
        "alice@contoso.com",
        "/var/lib/sandboxes/550e8400-e29b-41d4-a716-446655440000/work",
        "worker-node-99",
    ];

    it("maps every allowlisted error code to itself and static id-free text", () => {
        for (const code of TOOLS_SANDBOX_CLEANUP_SANITIZED_ERROR_CODES) {
            const rawErr = Object.assign(
                new Error(`Failure for ${SECRET_TOKENS.join(" ")}`),
                { code },
            );
            const sanitized = sanitizeToolsSandboxCleanupError(rawErr);
            expect(sanitized.code).toBe(code);
            expect(typeof sanitized.text).toBe("string");
            expect(sanitized.text.length).toBeGreaterThan(0);
            expect(sanitized.text).not.toMatch(UUID_RE);
            for (const token of SECRET_TOKENS) {
                expect(sanitized.text).not.toContain(token);
            }
        }
    });

    it("maps unknown codes, non-Error values, and sensitive strings to OTHER with zero leaked data", () => {
        const inputs = [
            Object.assign(new Error(`boom ${SECRET_TOKENS.join(" ")}`), { code: "TOTALLY_UNKNOWN_99" }),
            Object.assign(new Error("ABORTED: should not scrape message when explicit unknown code is set"), { code: "CUSTOM_VENDOR_CODE" }),
            Object.assign(new Error("failed"), { code: `sbx-${SECRET_UUID}` }),
            Object.assign(new Error("failed"), { code: "alice@contoso.com" }),
            new Error(`Raw failure for ${SECRET_TOKENS.join(" | ")}`),
            `raw string with ${SECRET_UUID} and alice@contoso.com`,
            { code: "ENOENT", message: `/tmp/${SECRET_UUID}/file` },
            null,
            undefined,
            42,
            true,
            ["array", SECRET_UUID],
            (() => {
                const throwing = {};
                Object.defineProperty(throwing, "code", { get() { throw new Error("getter boom"); } });
                Object.defineProperty(throwing, "message", { get() { throw new Error("msg boom"); } });
                return throwing;
            })(),
        ];

        for (const input of inputs) {
            const sanitized = sanitizeToolsSandboxCleanupError(input);
            expect(sanitized.code).toBe("OTHER");
            expect(sanitized.text.length).toBeGreaterThan(0);
            expect(sanitized.text).not.toMatch(UUID_RE);
            for (const token of SECRET_TOKENS) {
                expect(sanitized.text).not.toContain(token);
            }
        }
        expect(sanitizeToolsSandboxCleanupErrorCode("UNKNOWN_CODE")).toBe("OTHER");
        expect(sanitizeToolsSandboxCleanupErrorCode(`sbx-${SECRET_UUID}`)).toBe("OTHER");
    });

    it("handles SDK error classes, SQLSTATE prefixes, AbortError, aliases, and cyclic causes without leaking ids", () => {
        const providerErr = new ToolsSandboxProviderError({
            code: "PROVIDER_UNAVAILABLE",
            retryable: true,
            message: `Provider failed for sbx-secret-789 ${SECRET_UUID} alice@contoso.com`,
        });
        expect(sanitizeToolsSandboxCleanupError(providerErr).code).toBe("PROVIDER_UNAVAILABLE");
        expect(sanitizeToolsSandboxCleanupError(providerErr).text).not.toContain("sbx-secret-789");

        const serviceErr = new ToolsSandboxError({
            code: "SANDBOX_IN_USE",
            retryable: false,
            message: `Sandbox ${SECRET_UUID} held by Alice Smith`,
        });
        expect(sanitizeToolsSandboxCleanupError(serviceErr).code).toBe("SANDBOX_IN_USE");
        expect(sanitizeToolsSandboxCleanupError(serviceErr).text).not.toContain("Alice Smith");

        const assetDigestErr = new SystemWorkflowAssetError(
            "SYSTEM_WORKFLOW_DIGEST_MISMATCH",
            TOOLS_SANDBOX_CLEANUP_REF,
            `Mismatch at /opt/app/${SECRET_UUID}/workflow.yaml`,
        );
        expect(sanitizeToolsSandboxCleanupError(assetDigestErr).code).toBe("DIGEST_MISMATCH");
        expect(sanitizeToolsSandboxCleanupError(assetDigestErr).text).not.toContain(SECRET_UUID);

        // Postgres CHECK / trigger error (SQLSTATE 23514) with SYSTEM_WORKFLOW_LOCKED prefix.
        const pgTriggerErr = Object.assign(
            new Error(`SYSTEM_WORKFLOW_LOCKED: workflow_runs ${SECRET_UUID} cannot change`),
            { code: "23514" },
        );
        expect(sanitizeToolsSandboxCleanupError(pgTriggerErr).code).toBe("SYSTEM_WORKFLOW_LOCKED");
        expect(sanitizeToolsSandboxCleanupError(pgTriggerErr).text).not.toContain(SECRET_UUID);

        // Plain Error with leading allowlist code.
        const prefixErr = new Error(`SANDBOX_MANAGER_ONLY: caller ${SECRET_UUID}`);
        expect(sanitizeToolsSandboxCleanupError(prefixErr).code).toBe("SANDBOX_MANAGER_ONLY");
        expect(sanitizeToolsSandboxCleanupError(prefixErr).text).not.toContain(SECRET_UUID);

        // AbortError without explicit code -> ABORTED.
        const abortErr = Object.assign(new Error(`aborted ${SECRET_UUID}`), { name: "AbortError" });
        expect(sanitizeToolsSandboxCleanupError(abortErr).code).toBe("ABORTED");

        // Wrapped cause chain.
        const wrapped = new Error(`outer ${SECRET_UUID}`, {
            cause: Object.assign(new Error(`inner alice@contoso.com`), { code: "RELEASE_TIMEOUT" }),
        });
        expect(sanitizeToolsSandboxCleanupError(wrapped).code).toBe("RELEASE_TIMEOUT");
        expect(sanitizeToolsSandboxCleanupError(wrapped).text).not.toContain("alice@contoso.com");

        // Cyclic cause chain does not infinite-loop.
        const cyclic = new Error(`cyclic ${SECRET_UUID}`);
        cyclic.cause = cyclic;
        expect(sanitizeToolsSandboxCleanupError(cyclic).code).toBe("OTHER");

        // Error wrapper produces sanitized Error instance.
        const sanitizedErr = toToolsSandboxCleanupSanitizedError(providerErr);
        expect(sanitizedErr).toBeInstanceOf(ToolsSandboxCleanupSanitizedError);
        expect(sanitizedErr).toBeInstanceOf(Error);
        expect(sanitizedErr.code).toBe("PROVIDER_UNAVAILABLE");
        expect(sanitizedErr.message).not.toContain(SECRET_UUID);
        expect(sanitizedErr.message).not.toContain("alice@contoso.com");
    });
});

describe("T16: tools_sandbox_cleanup_status (Sandbox Manager only, read-only)", () => {
    it("enforces Sandbox Manager fixed session id via pure caller check and refuses other callers with SANDBOX_MANAGER_ONLY", async () => {
        const expectedManagerId = systemChildAgentUUID(systemAgentUUID("pilotswarm"), SANDBOX_MANAGER_AGENT_ID);
        expect(SANDBOX_MANAGER_SESSION_ID).toBe(expectedManagerId);
        expect(resolveSandboxManagerSessionId()).toBe(expectedManagerId);

        expect(isSandboxManagerCaller({ durableSessionId: expectedManagerId })).toBe(true);
        expect(isSandboxManagerCaller({ durableSessionId: systemAgentUUID("pilotswarm") })).toBe(false);
        expect(isSandboxManagerCaller({ durableSessionId: randomUUID() })).toBe(false);
        expect(isSandboxManagerCaller({ durableSessionId: `${expectedManagerId} ` })).toBe(false);
        expect(isSandboxManagerCaller({})).toBe(false);
        expect(isSandboxManagerCaller(null)).toBe(false);

        const spoofedSessionId = randomUUID();
        expect(() => assertSandboxManagerCaller({ durableSessionId: spoofedSessionId })).toThrow(ToolsSandboxCleanupSanitizedError);
        try {
            assertSandboxManagerCaller({ durableSessionId: spoofedSessionId });
        } catch (err) {
            expect(err.code).toBe("SANDBOX_MANAGER_ONLY");
            expect(err.message).not.toContain(spoofedSessionId);
            expect(err.message).not.toContain(expectedManagerId);
            expect(err.message).not.toMatch(UUID_RE);
        }

        // Tool factory exposes tools_sandbox_cleanup_status and refuses non-manager callers without touching catalog.
        let catalogTouched = false;
        const fakeCatalog = {
            async readToolsSandboxCleanupHealth() { catalogTouched = true; throw new Error("should not run"); },
            async readSystemWorkflowControl() { catalogTouched = true; throw new Error("should not run"); },
            async readToolsSandboxWorkerFleetStatus() { catalogTouched = true; throw new Error("should not run"); },
            async getSession() { catalogTouched = true; throw new Error("should not run"); },
        };
        const tools = createToolsSandboxCleanupManagerTools({ catalog: fakeCatalog });
        const statusTool = tools.find((t) => t.name === TOOLS_SANDBOX_CLEANUP_STATUS_TOOL_NAME);
        expect(statusTool).toBeDefined();
        expect(createToolsSandboxCleanupStatusTool({ catalog: fakeCatalog }).name).toBe(TOOLS_SANDBOX_CLEANUP_STATUS_TOOL_NAME);

        let rejected = null;
        try {
            await statusTool.handler({}, { durableSessionId: spoofedSessionId });
        } catch (err) {
            rejected = err;
        }
        expect(rejected).toBeInstanceOf(ToolsSandboxCleanupSanitizedError);
        expect(rejected.code).toBe("SANDBOX_MANAGER_ONLY");
        expect(rejected.message).not.toContain(spoofedSessionId);
        expect(rejected.message).not.toContain(expectedManagerId);
        expect(catalogTouched).toBe(false);
    });

    it("returns read-only status over PG16 with sanitized queue/run/fleet/control fields, exact 5m warning log line, and zero ids or actor names", { timeout: TIMEOUT }, async () => {
        const ctx = await createIsolatedCatalog("tsbx_st");
        try {
            const { catalog, pool, schema } = ctx;
            const s = qId(schema);
            const now = new Date("2026-12-19T05:00:00.000Z");

            // Create Sandbox Manager session row so its lifetimeId exists.
            await catalog.createSession(SANDBOX_MANAGER_SESSION_ID, {
                isSystem: true,
                agentId: SANDBOX_MANAGER_AGENT_ID,
                title: "Sandbox Manager",
            });
            const managerRow = await catalog.getSession(SANDBOX_MANAGER_SESSION_ID);
            expect(managerRow?.lifetimeId).toBeTruthy();

            // 1. Cold/empty database: read-only, does NOT create control row, logs nothing.
            const emptyLogs = [];
            const emptyStatus = await readToolsSandboxCleanupStatus(
                {
                    catalog,
                    readLatestMarkedRun: (ref) => readLatestMarkedRunFromPg(pool, schema, ref),
                    log: (line) => emptyLogs.push(line),
                    now: () => now,
                },
                { durableSessionId: SANDBOX_MANAGER_SESSION_ID },
            );
            expect(emptyStatus).toEqual({
                action: "none",
                floor: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version,
                fleetNonUniform: false,
                passCount: 0,
                providerlessPassCount: 0,
                queue: {
                    pending: 0,
                    inProgress: 0,
                    failing: 0,
                    oldestOpenSeconds: null,
                    openOver5m: 0,
                    topErrorCodes: [],
                },
            });
            expect(emptyLogs).toEqual([]);
            // Confirm strictly read-only: control row still absent.
            expect(await catalog.readSystemWorkflowControl(TOOLS_SANDBOX_CLEANUP_REF)).toBeNull();

            // 2. Populate control row, active run, non-uniform workers, and cleanup queue with sensitive values.
            await catalog.createSystemWorkflowControl({
                ref: TOOLS_SANDBOX_CLEANUP_REF,
                minVersion: "1.2.0",
                minVersionSha256: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256,
            });
            const lastPassAt = "2026-12-19T04:59:50.000Z";
            await catalog.writeSystemWorkflowLastPass({
                ref: TOOLS_SANDBOX_CLEANUP_REF,
                summary: {
                    at: lastPassAt,
                    observed: 3,
                    stopped: 2,
                    claimed: 5,
                    completed: 4,
                    failed: 1,
                    deferred: 0,
                    workerHasProvider: true,
                    openOver5m: 2,
                    oldestOpenSeconds: 610,
                },
            });
            await catalog.bumpSystemWorkflowPassCounters({
                ref: TOOLS_SANDBOX_CLEANUP_REF,
                passDelta: 41,
                providerlessDelta: 3,
            });

            const runStartedAt = new Date("2026-12-19T03:00:00.000Z");
            const seededRun = await seedMarkedRun(pool, schema, {
                version: "1.2.0",
                lifetimeId: managerRow.lifetimeId,
                status: "running",
                createdAt: runStartedAt,
            });

            // Non-uniform live workers with sensitive worker ids and owner names.
            await catalog.workerHeartbeat({
                workerNodeId: "worker-alpha-secret-id",
                pool: "default",
                phase: "ready",
                owner: { provider: "aad", subject: "alice@contoso.com" },
                info: { capabilities: { [WORKER_CAPABILITY_TOOLS_SANDBOX_PROVIDERS_KEY]: ["aks"] } },
            });
            await catalog.workerHeartbeat({
                workerNodeId: "worker-beta-secret-id",
                pool: "default",
                phase: "ready",
                owner: { provider: "aad", subject: "bob@contoso.com" },
                info: { capabilities: { blobStore: true } },
            });

            const secretSandboxUuid = randomUUID();
            const secretAllocId = `alloc-${randomUUID()}`;
            const seedCleanup = async ({ status, attempts, ageSeconds, errorCode, errorMessage, sandboxId }) => {
                const createdAt = new Date(now.getTime() - ageSeconds * 1000);
                await pool.query(
                    `INSERT INTO ${s}.tools_sandbox_cleanup
                        (scope, sandbox_id, allocation_id, provider_id, release_payload, status, attempts,
                         last_error_code, last_error_message, created_at, updated_at, completed_at)
                     VALUES ('resource', $1, $2, 'aks', '{}'::jsonb, $3, $4, $5, $6, $7, $7, $8)`,
                    [
                        sandboxId,
                        secretAllocId,
                        status,
                        attempts,
                        errorCode,
                        errorMessage,
                        createdAt,
                        status === "completed" ? now : null,
                    ],
                );
            };

            // Completed old row -> excluded.
            await seedCleanup({
                sandboxId: `sbx-done-${secretSandboxUuid}`,
                status: "completed",
                attempts: 30,
                ageSeconds: 900,
                errorCode: "RELEASE_TIMEOUT",
                errorMessage: "done alice@contoso.com",
            });
            // 3 open rows: 2 over 5m (610s and 305s), 1 under 5m (60s).
            await seedCleanup({
                sandboxId: `sbx-open-1-${secretSandboxUuid}`,
                status: "in_progress",
                attempts: 12,
                ageSeconds: 610,
                errorCode: "PROVIDER_UNAVAILABLE",
                errorMessage: `actor=Alice Smith sandbox=${secretSandboxUuid}`,
            });
            await seedCleanup({
                sandboxId: `sbx-open-2-${secretSandboxUuid}`,
                status: "pending",
                attempts: 10,
                ageSeconds: 305,
                errorCode: `sbx-${secretSandboxUuid}:alice@contoso.com`,
                errorMessage: "raw error with bob@contoso.com",
            });
            await seedCleanup({
                sandboxId: `sbx-open-3-${secretSandboxUuid}`,
                status: "pending",
                attempts: 1,
                ageSeconds: 60,
                errorCode: "UNKNOWN_VENDOR_999",
                errorMessage: "unknown error",
            });

            const warnLogs = [];
            const statusTool = createToolsSandboxCleanupStatusTool({
                catalog,
                readLatestMarkedRun: (ref) => readLatestMarkedRunFromPg(pool, schema, ref),
                readControllerStatus: async () => "Running",
                log: (line) => warnLogs.push(line),
                now: () => now,
            });

            const result = await statusTool.handler({}, { durableSessionId: SANDBOX_MANAGER_SESSION_ID });
            expect(result).toEqual({
                action: "none",
                reason: "active",
                run: {
                    state: "running",
                    version: "1.2.0",
                    startedAt: runStartedAt.toISOString(),
                },
                floor: "1.2.0",
                fleetNonUniform: true,
                lastPass: {
                    at: lastPassAt,
                    observed: 3,
                    stopped: 2,
                    claimed: 5,
                    completed: 4,
                    failed: 1,
                    waiting: 0,
                    deferred: 0,
                    workerHasProvider: true,
                    openOver5m: 2,
                    oldestOpenSeconds: 610,
                },
                passCount: 42,
                providerlessPassCount: 3,
                queue: {
                    pending: 2,
                    inProgress: 1,
                    failing: 2,
                    oldestOpenSeconds: 610,
                    openOver5m: 2,
                    topErrorCodes: [
                        { code: "OTHER", count: 2 },
                        { code: "PROVIDER_UNAVAILABLE", count: 1 },
                    ],
                },
            });

            // A sweep of the providers that failed shows until the next one.
            const [sweep] = await catalog.claimToolsSandboxSweep(["a-provider"]);
            await catalog.recordToolsSandboxSweep({ ...sweep, failed: true });
            expect((await statusTool.handler({}, { durableSessionId: SANDBOX_MANAGER_SESSION_ID })).lastSweep).toEqual({ at: expect.stringMatching(/^\d{4}-.*Z$/), failed: 1 });
            warnLogs.pop();

            // Exact warning log line emitted once per call when openOver5m > 0.
            expect(warnLogs).toEqual([
                "[ToolsSandboxCleanup] 2 release(s) open more than 5 min, oldest 610 s",
            ]);
            expect(formatOpenReleasesOver5mWarning(0, 610)).toBeNull();
            expect(formatOpenReleasesOver5mWarning(1, 301)).toBe(
                "[ToolsSandboxCleanup] 1 release(s) open more than 5 min, oldest 301 s",
            );

            // Strict sanitization check: ZERO ids, UUIDs, actor names, emails, or unknown codes anywhere.
            const serialized = JSON.stringify(result);
            expect(serialized).not.toMatch(UUID_RE);
            expect(serialized).not.toContain(seededRun.runId);
            expect(serialized).not.toContain(seededRun.workflowSessionId);
            expect(serialized).not.toContain(SANDBOX_MANAGER_SESSION_ID);
            expect(serialized).not.toContain(managerRow.lifetimeId);
            expect(serialized).not.toContain(secretSandboxUuid);
            expect(serialized).not.toContain(secretAllocId);
            expect(serialized).not.toContain("worker-alpha");
            expect(serialized).not.toContain("worker-beta");
            expect(serialized).not.toContain("alice");
            expect(serialized).not.toContain("Alice");
            expect(serialized).not.toContain("bob");
            expect(serialized).not.toContain("UNKNOWN_VENDOR");
            expect(serialized).not.toContain("sbx-");
            expect(warnLogs[0]).not.toMatch(UUID_RE);
        } finally {
            await ctx.cleanup();
        }
    });

    it("reports paused, unreadable, held (current lifetime only), and deferred states without leaking ids, and sanitizes catalog errors", { timeout: TIMEOUT }, async () => {
        const ctx = await createIsolatedCatalog("tsbx_st_modes");
        try {
            const { catalog, pool, schema } = ctx;
            const s = qId(schema);
            const now = new Date("2026-12-19T05:00:00.000Z");

            await catalog.createSession(SANDBOX_MANAGER_SESSION_ID, {
                isSystem: true,
                agentId: SANDBOX_MANAGER_AGENT_ID,
                title: "Sandbox Manager",
            });
            const managerRow = await catalog.getSession(SANDBOX_MANAGER_SESSION_ID);

            await catalog.createSystemWorkflowControl({
                ref: TOOLS_SANDBOX_CLEANUP_REF,
                minVersion: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version,
                minVersionSha256: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256,
            });

            // 1. Paused run whose controller died -> still reports paused.
            const pausedRun = await seedMarkedRun(pool, schema, {
                version: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version,
                lifetimeId: managerRow.lifetimeId,
                status: "paused",
                pausedFrom: "running",
                createdAt: new Date("2026-12-19T04:10:00.000Z"),
            });
            const pausedStatus = await readToolsSandboxCleanupStatus(
                {
                    catalog,
                    readLatestMarkedRun: (ref) => readLatestMarkedRunFromPg(pool, schema, ref),
                    readControllerStatus: async () => "Terminated",
                    now: () => now,
                },
                { durableSessionId: SANDBOX_MANAGER_SESSION_ID },
            );
            expect(pausedStatus.reason).toBe("paused");
            expect(pausedStatus.run?.state).toBe("paused");

            // 2. Controller status probe throws sensitive error -> reports unreadable (does not throw or leak).
            const unreadableStatus = await readToolsSandboxCleanupStatus(
                {
                    catalog,
                    readLatestMarkedRun: (ref) => readLatestMarkedRunFromPg(pool, schema, ref),
                    readControllerStatus: async () => {
                        throw new Error(`duroxide timeout for session-${pausedRun.workflowSessionId} actor alice@contoso.com`);
                    },
                    now: () => now,
                },
                { durableSessionId: SANDBOX_MANAGER_SESSION_ID },
            );
            expect(unreadableStatus.reason).toBe("unreadable");
            expect(JSON.stringify(unreadableStatus)).not.toContain("alice");
            expect(JSON.stringify(unreadableStatus)).not.toMatch(UUID_RE);

            // 3. End the run and record an admin hold for the CURRENT manager lifetime -> reason: "held", hold has { kind, at } only.
            await pool.query(
                `UPDATE ${s}.workflow_runs
                    SET status = 'stopped',
                        paused_from = NULL,
                        finished_at = $2,
                        stop_requested_at = $2,
                        stop_deadline_at = $2,
                        stop_request = '{"actor":{"kind":"person","displayName":"Alice Admin"}}'::jsonb
                  WHERE run_id = $1`,
                [pausedRun.runId, now],
            );
            const holdAt = new Date("2026-12-19T04:55:00.000Z");
            await catalog.writeSystemWorkflowHold({
                ref: TOOLS_SANDBOX_CLEANUP_REF,
                kind: "stop",
                runId: pausedRun.runId,
                lifetimeId: managerRow.lifetimeId,
                at: holdAt,
            });
            const heldStatus = await readToolsSandboxCleanupStatus(
                {
                    catalog,
                    readLatestMarkedRun: (ref) => readLatestMarkedRunFromPg(pool, schema, ref),
                    now: () => now,
                },
                { durableSessionId: SANDBOX_MANAGER_SESSION_ID },
            );
            expect(heldStatus.reason).toBe("held");
            expect(heldStatus.run?.state).toBe("ended");
            expect(heldStatus.hold).toEqual({ kind: "stop", at: holdAt.toISOString() });
            expect(JSON.stringify(heldStatus)).not.toContain(pausedRun.runId);
            expect(JSON.stringify(heldStatus)).not.toContain(managerRow.lifetimeId);
            expect(JSON.stringify(heldStatus)).not.toMatch(UUID_RE);

            // 4. Stale hold from a PREVIOUS manager lifetime -> hold is omitted; raise floor above descriptor -> reason: "deferred".
            await catalog.writeSystemWorkflowHold({
                ref: TOOLS_SANDBOX_CLEANUP_REF,
                kind: "cancel",
                runId: pausedRun.runId,
                lifetimeId: `old-lifetime-${randomUUID()}`,
                at: holdAt,
            });
            await catalog.raiseSystemWorkflowFloor({
                ref: TOOLS_SANDBOX_CLEANUP_REF,
                version: "2.0.0",
                sha256: "sha-200",
            });
            const deferredStatus = await readToolsSandboxCleanupStatus(
                {
                    catalog,
                    readLatestMarkedRun: (ref) => readLatestMarkedRunFromPg(pool, schema, ref),
                    now: () => now,
                },
                { durableSessionId: SANDBOX_MANAGER_SESSION_ID },
            );
            expect(deferredStatus.hold).toBeUndefined();
            expect(deferredStatus.floor).toBe("2.0.0");
            expect(deferredStatus.reason).toBe("deferred");
            expect(JSON.stringify(deferredStatus)).not.toMatch(UUID_RE);

            // 5. Underlying catalog failure with ids/actor names -> rejected with sanitized error only.
            const failingSecretUuid = randomUUID();
            let caught = null;
            try {
                await readToolsSandboxCleanupStatus(
                    {
                        catalog: {
                            getSession: (id) => catalog.getSession(id),
                            readSystemWorkflowControl: (ref) => catalog.readSystemWorkflowControl(ref),
                            readToolsSandboxWorkerFleetStatus: (opts) => catalog.readToolsSandboxWorkerFleetStatus(opts),
                            async readToolsSandboxCleanupHealth() {
                                throw Object.assign(
                                    new Error(`PG failure on sandbox sbx-${failingSecretUuid} user alice@contoso.com`),
                                    { code: "42P01" },
                                );
                            },
                        },
                    },
                    { durableSessionId: SANDBOX_MANAGER_SESSION_ID },
                );
            } catch (err) {
                caught = err;
            }
            expect(caught).toBeInstanceOf(ToolsSandboxCleanupSanitizedError);
            expect(caught.code).toBe("OTHER");
            expect(caught.message).not.toContain(failingSecretUuid);
            expect(caught.message).not.toContain("alice@contoso.com");
            expect(caught.message).not.toContain("42P01");
            expect(caught.message).not.toMatch(UUID_RE);
        } finally {
            await ctx.cleanup();
        }
    });
});
