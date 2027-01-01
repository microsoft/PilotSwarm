/**
 * Trusted system Workflow start and guarded admission tests (candidate 8, T07).
 *
 * Run:
 *   npm run build && node --env-file=../../.env ../../node_modules/vitest/vitest.mjs run test/local/workflow-system-admission.test.js
 */
import { installDefaultIdentity } from "../helpers/prepared-stores.js";
import { describe, it, expect } from "vitest";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { useSuiteEnv } from "../helpers/local-env.js";
import { CMS_MIGRATIONS } from "../../src/cms-migrations.ts";
import { runMigrations } from "../../src/pg-migrator.ts";
import {
    PgSessionCatalog,
    lockSystemWorkflowControl,
    raiseSystemWorkflowFloorInTx,
    readSystemWorkflowControl,
    writeSystemWorkflowHoldInTx,
} from "../../src/cms.ts";
import { WorkflowStore, WorkflowStoreError } from "../../src/workflow/store.ts";
import { startSessionWorkflowDefinition } from "../../src/workflow/session-definitions.ts";
import {
    SANDBOX_MANAGER_AGENT_ID,
    TOOLS_SANDBOX_CLEANUP_DESCRIPTOR,
    TOOLS_SANDBOX_CLEANUP_REF,
    loadSystemWorkflow,
} from "../../src/workflow/system-workflows.ts";
import { compileWorkflow } from "../../src/workflow/compiler.ts";
import { jsonSha256 } from "../../src/workflow/json.ts";

const getEnv = useSuiteEnv(import.meta.url);
const CMS_LOCK_SEED = 0x63_6d_73;
const TIMEOUT = 120_000;

const ORDINARY_YAML = `apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata:
  name: normal-wf
  version: "1.0.0"
initial: wait_step
states:
  wait_step:
    type: wait
    seconds: 10
    transition:
      next:
        elapsed: done
  done:
    type: terminal
    outcome: succeeded
`;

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
        max: 8,
        ...(relaxSsl ? { ssl: { rejectUnauthorized: false } } : {}),
    };
}

async function setupEnv() {
    const connStr = getEnv().store;
    const pool = new pg.Pool(pgPoolConfig(connStr));
    const schema = `syswf_adm_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
    const s = qId(schema);
    await pool.query(`CREATE SCHEMA ${s}`);
    await runMigrations(pool, schema, CMS_MIGRATIONS(schema), CMS_LOCK_SEED);
    await installDefaultIdentity(pool, schema);
    const catalog = await PgSessionCatalog.create(connStr, schema);
    const store = new WorkflowStore(pool, schema);
    const dispatches = [];
    const duroxideClient = {
        async startOrchestrationVersioned(id, name, input, version) {
            dispatches.push({ id, name, input, version });
        },
        async enqueueEvent() {},
        async getStatus() { return { status: "Running" }; },
    };
    const host = { catalog, store, duroxideClient };
    return {
        pool,
        schema,
        s,
        catalog,
        store,
        host,
        dispatches,
        async teardown() {
            try { await catalog.close(); } catch {}
            try { await pool.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`); } finally { await pool.end(); }
        },
    };
}

async function createSessionRow(pool, s, sessionId, agentId = null) {
    await pool.query(
        `SELECT ${s}.cms_create_session($1, NULL, NULL, NULL, TRUE, $2, NULL, NULL, NULL, NULL)`,
        [sessionId, agentId],
    );
    const { rows } = await pool.query(`SELECT lifetime_id FROM ${s}.sessions WHERE session_id = $1`, [sessionId]);
    return rows[0].lifetime_id;
}

async function countWorkflowSessions(pool, s, parentSessionId) {
    const { rows } = await pool.query(
        `SELECT count(*)::int AS n FROM ${s}.sessions WHERE parent_session_id = $1 AND session_kind = 'workflow'`,
        [parentSessionId],
    );
    return Number(rows[0].n);
}

describe("T07: trusted systemStart and guarded admission", () => {
    it("normal start never writes a system marker or attestation, even on identical YAML", { timeout: TIMEOUT }, async () => {
        const env = await setupEnv();
        try {
            const { pool, s, store, host } = env;
            const userSessionId = randomUUID();
            await createSessionRow(pool, s, userSessionId, null);

            const compiled = compileWorkflow(ORDINARY_YAML);
            expect(compiled.valid).toBe(true);
            const saved = await store.sessionDefinitions.save({
                ownerSessionId: userSessionId,
                name: "normal-wf",
                yaml: ORDINARY_YAML,
                compiled,
                expected: null,
                actor: { kind: "user", provider: "entra", subject: "u1" },
                operationId: "op-save-normal",
                requestSha256: jsonSha256({ op: "save-normal" }),
                seenBySession: false,
            });

            const started = await startSessionWorkflowDefinition(host, {
                ownerSessionId: userSessionId,
                definition: { definitionId: saved.receipt.definitionId },
                inputs: {},
                actor: { kind: "user", provider: "entra", subject: "u1" },
                operationId: "op-start-normal",
                key: "normal-1",
            });
            expect(started.runId).toBeTruthy();

            const sessRow = (await pool.query(`SELECT system_ref FROM ${s}.sessions WHERE session_id = $1`, [started.workflowId])).rows[0];
            expect(sessRow.system_ref).toBeNull();

            const runRow = (await pool.query(
                `SELECT system_ref, system_version, system_yaml_sha256, system_manager_lifetime_id FROM ${s}.workflow_runs WHERE run_id = $1`,
                [started.runId],
            )).rows[0];
            expect(runRow.system_ref).toBeNull();
            expect(runRow.system_version).toBeNull();
            expect(runRow.system_yaml_sha256).toBeNull();
            expect(runRow.system_manager_lifetime_id).toBeNull();
        } finally {
            await env.teardown();
        }
    });

    it("trusted systemStart admits marked session + attested run atomically, enforces singleton, and refuses stale lifetime, hold, and lower/mismatched floor inside the transaction", { timeout: TIMEOUT }, async () => {
        const env = await setupEnv();
        try {
            const { pool, schema, s, store, host, dispatches } = env;
            const managerId = randomUUID();
            const lifetime1 = await createSessionRow(pool, s, managerId, SANDBOX_MANAGER_AGENT_ID);
            const loaded = loadSystemWorkflow(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR);

            // Attach the shipped cleanup workflow to the manager session via internalSystemAttach.
            const attached = await store.sessionDefinitions.attachPackage({
                ownerSessionId: managerId,
                name: TOOLS_SANDBOX_CLEANUP_REF,
                yaml: loaded.yaml,
                compiled: loaded.compiled,
                package: {
                    packageId: "sdk-mgmt",
                    packageName: "pilotswarm",
                    semver: loaded.descriptor.version,
                    sha256: loaded.yamlSha256,
                    cardDigest: loaded.cardDigest,
                },
                card: loaded.card,
                actor: { kind: "system", name: "sandbox-manager" },
                operationId: "op-attach-sys-v1",
                requestSha256: jsonSha256({ op: "attach-v1", sha: loaded.yamlSha256 }),
                seenBySession: false,
                internalSystemAttach: { marker: TOOLS_SANDBOX_CLEANUP_REF, managerSessionId: managerId },
            });

            // 1. Trusted systemStart admits marked shell + attested run in one transaction.
            const start1 = await startSessionWorkflowDefinition(host, {
                ownerSessionId: managerId,
                definition: { definitionId: attached.receipt.definitionId },
                revision: attached.receipt.revision,
                inputs: {},
                actor: { kind: "system", name: "sandbox-manager" },
                operationId: `tools-sandbox-cleanup:${lifetime1}:first`,
                key: `tools-sandbox-cleanup:${lifetime1}:first`,
                systemStart: {
                    ref: TOOLS_SANDBOX_CLEANUP_REF,
                    version: loaded.descriptor.version,
                    yamlSha256: loaded.yamlSha256,
                    managerLifetimeId: lifetime1,
                },
            });
            expect(start1.runId).toBeTruthy();
            expect(start1.replayed).toBe(false);
            expect(dispatches.length).toBe(1);

            const sess1 = (await pool.query(`SELECT system_ref FROM ${s}.sessions WHERE session_id = $1`, [start1.workflowId])).rows[0];
            expect(sess1.system_ref).toBe(TOOLS_SANDBOX_CLEANUP_REF);

            const run1 = await store.readRun(start1.runId);
            expect(run1?.systemRef).toBe(TOOLS_SANDBOX_CLEANUP_REF);
            expect(run1?.systemVersion).toBe(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version);
            expect(run1?.systemYamlSha256).toBe(loaded.yamlSha256);
            expect(run1?.systemManagerLifetimeId).toBe(lifetime1);

            const control1 = await readSystemWorkflowControl(pool, schema, TOOLS_SANDBOX_CLEANUP_REF);
            expect(control1?.minVersion).toBe(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version);
            expect(control1?.minVersionSha256).toBe(loaded.yamlSha256);
            expect(control1?.passCount).toBe(0);
            expect(control1?.providerlessPassCount).toBe(0);

            // Idempotent replay of the same key re-dispatches without creating a second run.
            const replay1 = await startSessionWorkflowDefinition(host, {
                ownerSessionId: managerId,
                definition: { definitionId: attached.receipt.definitionId },
                revision: attached.receipt.revision,
                inputs: {},
                actor: { kind: "system", name: "sandbox-manager" },
                operationId: `tools-sandbox-cleanup:${lifetime1}:first`,
                key: `tools-sandbox-cleanup:${lifetime1}:first`,
                systemStart: {
                    ref: TOOLS_SANDBOX_CLEANUP_REF,
                    version: loaded.descriptor.version,
                    yamlSha256: loaded.yamlSha256,
                    managerLifetimeId: lifetime1,
                },
            });
            expect(replay1.replayed).toBe(true);
            expect(replay1.runId).toBe(start1.runId);
            expect(dispatches.length).toBe(2);

            // 2. Singleton: while active, a second admission with a new key is refused and leaves no orphan shell.
            const beforeSingleton = await countWorkflowSessions(pool, s, managerId);
            await expect(startSessionWorkflowDefinition(host, {
                ownerSessionId: managerId,
                definition: { definitionId: attached.receipt.definitionId },
                revision: attached.receipt.revision,
                inputs: {},
                actor: { kind: "system", name: "sandbox-manager" },
                operationId: `tools-sandbox-cleanup:${lifetime1}:dup`,
                key: `tools-sandbox-cleanup:${lifetime1}:dup`,
                systemStart: {
                    ref: TOOLS_SANDBOX_CLEANUP_REF,
                    version: loaded.descriptor.version,
                    yamlSha256: loaded.yamlSha256,
                    managerLifetimeId: lifetime1,
                },
            })).rejects.toMatchObject({ code: "SYSTEM_WORKFLOW_ACTIVE_RUN_EXISTS" });
            expect(await countWorkflowSessions(pool, s, managerId)).toBe(beforeSingleton);

            // End run1 so subsequent admission guards (stale lifetime, hold, floor) are exercised cleanly.
            await pool.query(
                `UPDATE ${s}.workflow_runs SET status = 'failed', finished_at = now() WHERE run_id = $1`,
                [start1.runId],
            );

            // 3. Stale manager lifetime refused inside the admission transaction; zero orphan shell.
            const beforeStale = await countWorkflowSessions(pool, s, managerId);
            await expect(startSessionWorkflowDefinition(host, {
                ownerSessionId: managerId,
                definition: { definitionId: attached.receipt.definitionId },
                revision: attached.receipt.revision,
                inputs: {},
                actor: { kind: "system", name: "sandbox-manager" },
                operationId: `tools-sandbox-cleanup:stale:${start1.runId}`,
                key: `tools-sandbox-cleanup:stale:${start1.runId}`,
                systemStart: {
                    ref: TOOLS_SANDBOX_CLEANUP_REF,
                    version: loaded.descriptor.version,
                    yamlSha256: loaded.yamlSha256,
                    managerLifetimeId: "stale-lifetime-id",
                },
            })).rejects.toMatchObject({ code: "STALE_MANAGER_LIFETIME" });
            expect(await countWorkflowSessions(pool, s, managerId)).toBe(beforeStale);

            // 4. Admin hold for the current lifetime is refused inside the admission transaction; zero orphan shell.
            const holdClient = await pool.connect();
            try {
                await holdClient.query("BEGIN");
                await writeSystemWorkflowHoldInTx(holdClient, schema, {
                    ref: TOOLS_SANDBOX_CLEANUP_REF,
                    kind: "stop",
                    runId: start1.runId,
                    lifetimeId: lifetime1,
                });
                await holdClient.query("COMMIT");
            } finally {
                holdClient.release();
            }

            const beforeHeld = await countWorkflowSessions(pool, s, managerId);
            let heldErr = null;
            try {
                await startSessionWorkflowDefinition(host, {
                    ownerSessionId: managerId,
                    definition: { definitionId: attached.receipt.definitionId },
                    revision: attached.receipt.revision,
                    inputs: {},
                    actor: { kind: "system", name: "sandbox-manager" },
                    operationId: `tools-sandbox-cleanup:${lifetime1}:after-hold`,
                    key: `tools-sandbox-cleanup:${lifetime1}:after-hold`,
                    systemStart: {
                        ref: TOOLS_SANDBOX_CLEANUP_REF,
                        version: loaded.descriptor.version,
                        yamlSha256: loaded.yamlSha256,
                        managerLifetimeId: lifetime1,
                    },
                });
            } catch (err) {
                heldErr = err;
            }
            expect(heldErr).toBeInstanceOf(WorkflowStoreError);
            expect(heldErr.code).toBe("SYSTEM_WORKFLOW_HELD");
            expect(heldErr.details?.hold?.kind).toBe("stop");
            expect(await countWorkflowSessions(pool, s, managerId)).toBe(beforeHeld);

            // New manager lifetime clears the old lifetime's hold on admission!
            const lifetime2 = randomUUID();
            await pool.query(`UPDATE ${s}.sessions SET lifetime_id = $2 WHERE session_id = $1`, [managerId, lifetime2]);
            const start2 = await startSessionWorkflowDefinition(host, {
                ownerSessionId: managerId,
                definition: { definitionId: attached.receipt.definitionId },
                revision: attached.receipt.revision,
                inputs: {},
                actor: { kind: "system", name: "sandbox-manager" },
                operationId: `tools-sandbox-cleanup:${lifetime2}:first`,
                key: `tools-sandbox-cleanup:${lifetime2}:first`,
                systemStart: {
                    ref: TOOLS_SANDBOX_CLEANUP_REF,
                    version: loaded.descriptor.version,
                    yamlSha256: loaded.yamlSha256,
                    managerLifetimeId: lifetime2,
                },
            });
            expect(start2.runId).toBeTruthy();
            const controlAfterRestart = await readSystemWorkflowControl(pool, schema, TOOLS_SANDBOX_CLEANUP_REF);
            expect(controlAfterRestart?.hold).toBeNull();

            // End run2 to test version floor checks.
            await pool.query(
                `UPDATE ${s}.workflow_runs SET status = 'completed', finished_at = now() WHERE run_id = $1`,
                [start2.runId],
            );

            // 5. Lower version than floor is refused inside the transaction (SYSTEM_WORKFLOW_DEFERRED); zero orphan shell.
            const floorClient = await pool.connect();
            try {
                await floorClient.query("BEGIN");
                await raiseSystemWorkflowFloorInTx(floorClient, schema, {
                    ref: TOOLS_SANDBOX_CLEANUP_REF,
                    version: "2.0.0",
                    sha256: "f".repeat(64),
                });
                await floorClient.query("COMMIT");
            } finally {
                floorClient.release();
            }

            const beforeDefer = await countWorkflowSessions(pool, s, managerId);
            await expect(startSessionWorkflowDefinition(host, {
                ownerSessionId: managerId,
                definition: { definitionId: attached.receipt.definitionId },
                revision: attached.receipt.revision,
                inputs: {},
                actor: { kind: "system", name: "sandbox-manager" },
                operationId: `tools-sandbox-cleanup:${lifetime2}:lower`,
                key: `tools-sandbox-cleanup:${lifetime2}:lower`,
                systemStart: {
                    ref: TOOLS_SANDBOX_CLEANUP_REF,
                    version: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version,
                    yamlSha256: loaded.yamlSha256,
                    managerLifetimeId: lifetime2,
                },
            })).rejects.toMatchObject({ code: "SYSTEM_WORKFLOW_DEFERRED" });
            expect(await countWorkflowSessions(pool, s, managerId)).toBe(beforeDefer);

            // Same version as floor with a different digest -> DIGEST_MISMATCH; zero orphan shell.
            await expect(startSessionWorkflowDefinition(host, {
                ownerSessionId: managerId,
                definition: { definitionId: attached.receipt.definitionId },
                revision: attached.receipt.revision,
                inputs: {},
                actor: { kind: "system", name: "sandbox-manager" },
                operationId: `tools-sandbox-cleanup:${lifetime2}:digest-mismatch`,
                key: `tools-sandbox-cleanup:${lifetime2}:digest-mismatch`,
                systemStart: {
                    ref: TOOLS_SANDBOX_CLEANUP_REF,
                    version: "2.0.0",
                    yamlSha256: loaded.yamlSha256,
                    managerLifetimeId: lifetime2,
                },
            })).rejects.toMatchObject({ code: "DIGEST_MISMATCH" });
            expect(await countWorkflowSessions(pool, s, managerId)).toBe(beforeDefer);

            // Higher version than floor -> raises floor inside the same transaction and admits.
            const v21Yaml = loaded.yaml.replace(`version: "${TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version}"`, 'version: "2.1.0"');
            const v21Compiled = compileWorkflow(v21Yaml);
            expect(v21Compiled.valid).toBe(true);
            const attachedV21 = await store.sessionDefinitions.attachPackage({
                ownerSessionId: managerId,
                name: TOOLS_SANDBOX_CLEANUP_REF,
                yaml: v21Yaml,
                compiled: v21Compiled,
                package: {
                    packageId: "sdk-mgmt",
                    packageName: "pilotswarm",
                    semver: "2.1.0",
                    sha256: v21Compiled.yamlSha256,
                    cardDigest: loaded.cardDigest,
                },
                card: loaded.card,
                actor: { kind: "system", name: "sandbox-manager" },
                operationId: "op-attach-sys-v21",
                requestSha256: jsonSha256({ op: "attach-v21", sha: v21Compiled.yamlSha256 }),
                seenBySession: false,
                internalSystemAttach: { marker: TOOLS_SANDBOX_CLEANUP_REF, managerSessionId: managerId },
            });
            const start3 = await startSessionWorkflowDefinition(host, {
                ownerSessionId: managerId,
                definition: { definitionId: attachedV21.receipt.definitionId },
                revision: attachedV21.receipt.revision,
                inputs: {},
                actor: { kind: "system", name: "sandbox-manager" },
                operationId: `tools-sandbox-cleanup:${lifetime2}:v21`,
                key: `tools-sandbox-cleanup:${lifetime2}:v21`,
                systemStart: {
                    ref: TOOLS_SANDBOX_CLEANUP_REF,
                    version: "2.1.0",
                    yamlSha256: v21Compiled.yamlSha256,
                    managerLifetimeId: lifetime2,
                },
            });
            expect(start3.runId).toBeTruthy();
            const controlV21 = await readSystemWorkflowControl(pool, schema, TOOLS_SANDBOX_CLEANUP_REF);
            expect(controlV21?.minVersion).toBe("2.1.0");
            expect(controlV21?.minVersionSha256).toBe(v21Compiled.yamlSha256);
        } finally {
            await env.teardown();
        }
    });

    it("acquires the control-row lock BEFORE any session lock (review3 fix (b))", { timeout: TIMEOUT }, async () => {
        const env = await setupEnv();
        try {
            const { pool, schema, s, store, host } = env;
            const managerId = randomUUID();
            const lifetime1 = await createSessionRow(pool, s, managerId, SANDBOX_MANAGER_AGENT_ID);
            const loaded = loadSystemWorkflow(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR);

            const attached = await store.sessionDefinitions.attachPackage({
                ownerSessionId: managerId,
                name: TOOLS_SANDBOX_CLEANUP_REF,
                yaml: loaded.yaml,
                compiled: loaded.compiled,
                package: {
                    packageId: "sdk-mgmt",
                    packageName: "pilotswarm",
                    semver: loaded.descriptor.version,
                    sha256: loaded.yamlSha256,
                    cardDigest: loaded.cardDigest,
                },
                card: loaded.card,
                actor: { kind: "system", name: "sandbox-manager" },
                operationId: "op-attach-lock-order",
                requestSha256: jsonSha256({ op: "attach-lock-order" }),
                seenBySession: false,
                internalSystemAttach: { marker: TOOLS_SANDBOX_CLEANUP_REF, managerSessionId: managerId },
            });

            // Seed the control row and hold FOR UPDATE on it in connA.
            const connA = await pool.connect();
            const connB = await pool.connect();
            try {
                await connA.query("BEGIN");
                await lockSystemWorkflowControl(connA, schema, TOOLS_SANDBOX_CLEANUP_REF, {
                    minVersion: loaded.descriptor.version,
                    minVersionSha256: loaded.yamlSha256,
                });

                // Start guarded admission concurrently; it MUST wait on the control row first.
                let settled = false;
                const admissionPromise = startSessionWorkflowDefinition(host, {
                    ownerSessionId: managerId,
                    definition: { definitionId: attached.receipt.definitionId },
                    revision: attached.receipt.revision,
                    inputs: {},
                    actor: { kind: "system", name: "sandbox-manager" },
                    operationId: `tools-sandbox-cleanup:${lifetime1}:lock-order`,
                    key: `tools-sandbox-cleanup:${lifetime1}:lock-order`,
                    systemStart: {
                        ref: TOOLS_SANDBOX_CLEANUP_REF,
                        version: loaded.descriptor.version,
                        yamlSha256: loaded.yamlSha256,
                        managerLifetimeId: lifetime1,
                    },
                }).then((res) => { settled = true; return res; });

                // Give the admission TX time to hit the control-row lock.
                await new Promise((r) => setTimeout(r, 150));
                expect(settled).toBe(false);

                // While admission is blocked on the control row, the manager session row MUST NOT be locked yet!
                await connB.query("BEGIN");
                const probe = await connB.query(
                    `SELECT session_id FROM ${s}.sessions WHERE session_id = $1 FOR UPDATE NOWAIT`,
                    [managerId],
                );
                expect(probe.rows.length).toBe(1);
                await connB.query("ROLLBACK");

                // Release the control-row lock -> admission finishes cleanly.
                await connA.query("COMMIT");
                const result = await admissionPromise;
                expect(result.runId).toBeTruthy();
            } finally {
                try { await connA.query("ROLLBACK"); } catch {}
                try { await connB.query("ROLLBACK"); } catch {}
                connA.release();
                connB.release();
            }
        } finally {
            await env.teardown();
        }
    });

    it("increments monotonic run_generation only on admitted runs and refuses stale expectedGeneration under lock", { timeout: TIMEOUT }, async () => {
        const env = await setupEnv();
        try {
            const { pool, schema, s, store, host } = env;
            const managerId = randomUUID();
            const lifetime1 = await createSessionRow(pool, s, managerId, SANDBOX_MANAGER_AGENT_ID);
            const loaded = loadSystemWorkflow(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR);
            const attached = await store.sessionDefinitions.attachPackage({
                ownerSessionId: managerId,
                name: TOOLS_SANDBOX_CLEANUP_REF,
                yaml: loaded.yaml,
                compiled: loaded.compiled,
                package: {
                    packageId: "sdk-mgmt",
                    packageName: "pilotswarm",
                    semver: loaded.descriptor.version,
                    sha256: loaded.yamlSha256,
                    cardDigest: loaded.cardDigest,
                },
                card: loaded.card,
                actor: { kind: "system", name: "sandbox-manager" },
                operationId: "op-attach-gen",
                requestSha256: jsonSha256({ op: "attach-gen", sha: loaded.yamlSha256 }),
                seenBySession: false,
                internalSystemAttach: { marker: TOOLS_SANDBOX_CLEANUP_REF, managerSessionId: managerId, managerLifetimeId: lifetime1 },
            });

            // Generation 1 admits cleanly and bumps run_generation from 0 -> 1.
            const start1 = await startSessionWorkflowDefinition(host, {
                ownerSessionId: managerId,
                definition: { definitionId: attached.receipt.definitionId },
                revision: attached.receipt.revision,
                inputs: {},
                actor: { kind: "system", name: "sandbox-manager" },
                operationId: `tools-sandbox-cleanup:${lifetime1}:1`,
                key: `tools-sandbox-cleanup:${lifetime1}:1`,
                systemStart: {
                    ref: TOOLS_SANDBOX_CLEANUP_REF,
                    version: loaded.descriptor.version,
                    yamlSha256: loaded.yamlSha256,
                    managerLifetimeId: lifetime1,
                    expectedGeneration: 1,
                },
            });
            expect(start1.replayed).toBe(false);
            expect((await readSystemWorkflowControl(pool, schema, TOOLS_SANDBOX_CLEANUP_REF))?.runGeneration).toBe(1);

            // Idempotent replay of generation 1 does NOT bump run_generation.
            const replay1 = await startSessionWorkflowDefinition(host, {
                ownerSessionId: managerId,
                definition: { definitionId: attached.receipt.definitionId },
                revision: attached.receipt.revision,
                inputs: {},
                actor: { kind: "system", name: "sandbox-manager" },
                operationId: `tools-sandbox-cleanup:${lifetime1}:1`,
                key: `tools-sandbox-cleanup:${lifetime1}:1`,
                systemStart: {
                    ref: TOOLS_SANDBOX_CLEANUP_REF,
                    version: loaded.descriptor.version,
                    yamlSha256: loaded.yamlSha256,
                    managerLifetimeId: lifetime1,
                    expectedGeneration: 1,
                },
            });
            expect(replay1.replayed).toBe(true);
            expect(replay1.runId).toBe(start1.runId);
            expect((await readSystemWorkflowControl(pool, schema, TOOLS_SANDBOX_CLEANUP_REF))?.runGeneration).toBe(1);

            // End run1 so no active run exists; stale expectedGeneration (1 instead of 2) with a new key MUST refuse
            // without creating an orphan shell or bumping run_generation.
            await pool.query(
                `UPDATE ${s}.workflow_runs SET status = 'failed', finished_at = now() WHERE run_id = $1`,
                [start1.runId],
            );
            const shellsBeforeStale = await countWorkflowSessions(pool, s, managerId);
            await expect(startSessionWorkflowDefinition(host, {
                ownerSessionId: managerId,
                definition: { definitionId: attached.receipt.definitionId },
                revision: attached.receipt.revision,
                inputs: {},
                actor: { kind: "system", name: "sandbox-manager" },
                operationId: `tools-sandbox-cleanup:${lifetime1}:stale-gen-1`,
                key: `tools-sandbox-cleanup:${lifetime1}:stale-gen-1`,
                systemStart: {
                    ref: TOOLS_SANDBOX_CLEANUP_REF,
                    version: loaded.descriptor.version,
                    yamlSha256: loaded.yamlSha256,
                    managerLifetimeId: lifetime1,
                    expectedGeneration: 1,
                },
            })).rejects.toMatchObject({ code: "SYSTEM_WORKFLOW_STALE_GENERATION" });
            expect(await countWorkflowSessions(pool, s, managerId)).toBe(shellsBeforeStale);
            expect((await readSystemWorkflowControl(pool, schema, TOOLS_SANDBOX_CLEANUP_REF))?.runGeneration).toBe(1);

            // Generation 2 admits cleanly and bumps run_generation from 1 -> 2.
            const start2 = await startSessionWorkflowDefinition(host, {
                ownerSessionId: managerId,
                definition: { definitionId: attached.receipt.definitionId },
                revision: attached.receipt.revision,
                inputs: {},
                actor: { kind: "system", name: "sandbox-manager" },
                operationId: `tools-sandbox-cleanup:${lifetime1}:2`,
                key: `tools-sandbox-cleanup:${lifetime1}:2`,
                systemStart: {
                    ref: TOOLS_SANDBOX_CLEANUP_REF,
                    version: loaded.descriptor.version,
                    yamlSha256: loaded.yamlSha256,
                    managerLifetimeId: lifetime1,
                    expectedGeneration: 2,
                },
            });
            expect(start2.replayed).toBe(false);
            expect(start2.runId).not.toBe(start1.runId);
            expect((await readSystemWorkflowControl(pool, schema, TOOLS_SANDBOX_CLEANUP_REF))?.runGeneration).toBe(2);
        } finally {
            await env.teardown();
        }
    });
});
