/**
 * Unit 4 Part A RED/GREEN tests for B3, Workflow M1, m6, m13, and Workflow B9.
 *
 * Proves:
 *  - B3: Durable child created from a Shared parent joins the EXACT same named
 *    sandbox in PostgreSQL; durable child from a Dedicated parent mints a NEW
 *    Dedicated sandbox with the parent's pinned (providerId, profileId,
 *    profileRevision); unreadable parent binding fails closed with
 *    SANDBOX_BINDING_MISSING.
 *  - m13: spawn_agent refuses toolsSandbox/tools_sandbox arguments ONLY for
 *    managed parents (Worker parents keep exact main behavior).
 *  - B3 + Workflow M1: Workflow tool calls of a managed session opened via
 *    real SessionManager.openWorkflowToolExecutor run inside
 *    SupervisedProcessToolsSandboxProvider with exact injective call IDs
 *    `wf:<attempt>.<callOrdinal>:<sha256(JCS(["workflow", runId, nodeExecutionId, attempt, callOrdinal])).slice(0,40)>`
 *    and zero local CLI RPC execution.
 *  - m6 + B9 (Workflow): Managed script refusal uses FORBIDDEN (not
 *    CATALOG_MISMATCH), respects routingTable.supportsManagedScripts instead
 *    of hardcoding false, and Worker Workflow script states make 0 extra
 *    binding DB queries across repeated script states.
 *
 * Run:
 *   npm exec --workspace=packages/sdk -- vitest run test/local/tools-sandbox-inheritance.test.js
 */
import "../helpers/tools-sandbox-on.js";
import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import crypto, { randomUUID } from "node:crypto";

import { SessionManager } from "../../src/session-manager.ts";
import { ModelProviderRegistry } from "../../src/model-providers.ts";
import {
    ToolsSandboxError,
    ToolsSandboxProviderRegistry,
    canonicalizeJsonRfc8785,
    createCmsCheckoutWriterLeaseStore,
    createCmsManagedToolCallJournalStore,
    createCmsToolsSandboxAuthorityStore,
} from "../../src/index.ts";
import { SYSTEM_USER_PRINCIPAL } from "../../src/cms.ts";
import { runScriptNode } from "../../src/workflow/runner.ts";
import { WORKFLOW_TOOL_POLICY, captureWorkflowTools } from "../../src/workflow/tool-policy.ts";
import { useSuiteEnv } from "../helpers/local-env.js";
import { createCatalog } from "../helpers/cms-helpers.js";
import { createNativeCopilotProvider } from "../helpers/native-copilot-provider.mjs";
import { createFeaturePolicy } from "../helpers/feature-policy.mjs";
import { SupervisedProcessToolsSandboxProvider } from "../helpers/supervised-process-tools-sandbox.mjs";
import { declareToolRows } from "../helpers/tool-rows-src.js";

// Every deployment tool has an identity row.
declareToolRows("echo", "append_counter", "deployment_note");

const MODEL = "gpt-5.6-terra";
const TIMEOUT = 90_000;
const getEnv = useSuiteEnv(import.meta.url);

const stubFacts = () => ({
    readFacts: async () => ({ count: 0, facts: [] }),
    storeFact: async () => ({ stored: true }),
    deleteFact: async () => ({ deleted: true }),
});

describe("ToolsSandbox child & Workflow inheritance, injective Workflow M1, m6, m13", () => {
    it("B3: resolves and persists Shared and Dedicated durable child inheritance in PostgreSQL 16 and fails closed on unreadable parent", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const home = mkdtempSync(join(tmpdir(), "ps-tsbx-b3-child-"));
        const provider = new SupervisedProcessToolsSandboxProvider();
        const providers = new ToolsSandboxProviderRegistry();
        providers.register(provider);
        const authority = createCmsToolsSandboxAuthorityStore(catalog);
        const journal = createCmsManagedToolCallJournalStore(catalog);
        const writerLeases = createCmsCheckoutWriterLeaseStore(catalog);

        const manager = new SessionManager(undefined, null, { turnTimeoutMs: 30_000 }, join(home, "state"));
        manager.setFactStore(stubFacts());
        manager.setSessionCatalog(catalog);
        manager.setToolsSandboxRuntime({ providers, authority, journal, writerLeases });

        try {
            // 1. Shared parent -> child joins EXACT same named sandbox (box-42)
            const sharedSandbox = await catalog.reserveSharedToolsSandbox({
                owner: { provider: "entra", subject: "ana" },
                name: "box-42",
                requestKey: `key-${randomUUID()}`,
                inputHash: "a".repeat(64),
                providerId: provider.id,
                profileId: "proc-runtime24",
                profileRevision: "r1",
            });
            await catalog.completeSharedToolsSandboxRetention({
                sandboxId: sharedSandbox.sandbox.sandboxId,
                workspaceRef: "wsref:box-42",
                workspaceRevision: "wrev-1",
            });
            const sharedParentId = randomUUID();
            await catalog.createSession(sharedParentId, {
                model: `fixture:${MODEL}`,
                owner: { provider: "entra", subject: "ana" },
                toolsSandbox: { kind: "shared", sandboxId: sharedSandbox.sandbox.sandboxId },
            });

            const sharedInherited = await manager.resolveChildToolsSandboxForSpawn(sharedParentId, {
                childOwner: { provider: "entra", subject: "ana" },
                childWorkspaceRef: "wsref:box-42",
            });
            expect(sharedInherited.toolsSandbox).toEqual({
                kind: "shared",
                sandboxId: sharedSandbox.sandbox.sandboxId,
            });

            const sharedChildId = randomUUID();
            await catalog.createSession(sharedChildId, {
                model: `fixture:${MODEL}`,
                parentSessionId: sharedParentId,
                owner: { provider: "entra", subject: "ana" },
                toolsSandbox: sharedInherited.toolsSandbox,
                resolvedToolsSandboxProfile: sharedInherited.resolvedToolsSandboxProfile,
            });
            const sharedChildBinding = await catalog.requireSessionSandboxBinding(sharedChildId);
            expect(sharedChildBinding.kind).toBe("shared");
            expect(sharedChildBinding.sandboxId).toBe(sharedSandbox.sandbox.sandboxId);

            // 2. Dedicated parent -> child mints a NEW dedicated sandbox with exact pinned profile
            const dedicatedParentId = randomUUID();
            await catalog.createSession(dedicatedParentId, {
                model: `fixture:${MODEL}`,
                owner: { provider: "entra", subject: "ana" },
                toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
                resolvedToolsSandboxProfile: {
                    providerId: provider.id,
                    profileId: "proc-runtime24",
                    profileRevision: "r1",
                },
            });
            const dedicatedParentBinding = await catalog.requireSessionSandboxBinding(dedicatedParentId);

            const dedInherited = await manager.resolveChildToolsSandboxForSpawn(dedicatedParentId, {
                childOwner: { provider: "entra", subject: "ana" },
            });
            expect(dedInherited.toolsSandbox).toEqual({ kind: "dedicated", profileId: "proc-runtime24" });
            expect(dedInherited.resolvedToolsSandboxProfile).toEqual({
                providerId: provider.id,
                profileId: "proc-runtime24",
                profileRevision: "r1",
            });

            const dedicatedChildId = randomUUID();
            await catalog.createSession(dedicatedChildId, {
                model: `fixture:${MODEL}`,
                parentSessionId: dedicatedParentId,
                owner: { provider: "entra", subject: "ana" },
                toolsSandbox: dedInherited.toolsSandbox,
                resolvedToolsSandboxProfile: dedInherited.resolvedToolsSandboxProfile,
            });
            const dedicatedChildBinding = await catalog.requireSessionSandboxBinding(dedicatedChildId);
            expect(dedicatedChildBinding.kind).toBe("dedicated");
            expect(dedicatedChildBinding.sandboxId).not.toBe(dedicatedParentBinding.sandboxId);
            const childSandboxRow = await catalog.getToolsSandbox(dedicatedChildBinding.sandboxId);
            expect(childSandboxRow?.providerId).toBe(provider.id);
            expect(childSandboxRow?.profileId).toBe("proc-runtime24");
            expect(childSandboxRow?.profileRevision).toBe("r1");

            // 3. Unreadable parent binding fails closed with SANDBOX_BINDING_MISSING
            let missingErr = null;
            try {
                await manager.resolveChildToolsSandboxForSpawn(randomUUID(), {
                    childOwner: { provider: "entra", subject: "ana" },
                });
            } catch (err) {
                missingErr = err;
            }
            expect(missingErr).toBeInstanceOf(ToolsSandboxError);
            expect(missingErr.code).toBe("SANDBOX_BINDING_MISSING");

            // 4. Unit 6a M2: A non-system child of a system session MUST NOT be bound to a
            // managed ToolsSandbox under the shared SYSTEM_USER_PRINCIPAL (system/system).
            const sysParentId = randomUUID();
            await catalog.createSession(sysParentId, {
                model: `fixture:${MODEL}`,
                isSystem: true,
                toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
                resolvedToolsSandboxProfile: {
                    providerId: provider.id,
                    profileId: "proc-runtime24",
                    profileRevision: "r1",
                },
            });
            let sysChildErr = null;
            try {
                await manager.resolveChildToolsSandboxForSpawn(sysParentId, {
                    childOwner: SYSTEM_USER_PRINCIPAL,
                });
            } catch (err) {
                sysChildErr = err;
            }
            expect(sysChildErr).toBeInstanceOf(ToolsSandboxError);
            expect(sysChildErr.code).toBe("FORBIDDEN");

            // Also when childOwner is omitted and resolveEffectiveSpawnOwner walks up to the system parent:
            let sysWalkErr = null;
            try {
                await manager.resolveChildToolsSandboxForSpawn(sysParentId, {
                    childOwner: null,
                });
            } catch (err) {
                sysWalkErr = err;
            }
            expect(sysWalkErr).toBeInstanceOf(ToolsSandboxError);
            expect(sysWalkErr.code).toBe("FORBIDDEN");
        } finally {
            await manager.shutdown();
            await catalog.close();
            rmSync(home, { recursive: true, force: true });
        }
    });

    it("m13: spawn_agent has no sandbox parameter and ignores unknown toolsSandbox keys as on main; child placement comes solely from the parent binding", { timeout: TIMEOUT }, async () => {
        const home = mkdtempSync(join(tmpdir(), "ps-tsbx-m13-"));
        const workDir = join(home, "work");
        mkdirSync(workDir, { recursive: true });
        let nullSpawnAnswer = "";
        let managedSpawnAnswer = "";

        const makeServer = (capture) => createNativeCopilotProvider((body) => {
            const toolMsgs = body.messages.filter((m) => m.role === "tool");
            if (toolMsgs.length > 0) {
                capture(toolMsgs.at(-1).content);
                return { content: "DONE" };
            }
            return {
                tools: [{
                    name: "spawn_agent",
                    args: { task: "child work", toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" } },
                }],
            };
        });

        const nullServer = await makeServer((msg) => { nullSpawnAnswer = msg; });
        const managedServer = await makeServer((msg) => { managedSpawnAnswer = msg; });
        const policy = await createFeaturePolicy();

        const provider = new SupervisedProcessToolsSandboxProvider({ workspaceDirs: { "src:work": workDir } });
        const providers = new ToolsSandboxProviderRegistry();
        providers.register(provider);
        const env = getEnv();
        const catalog = await createCatalog(env);
        const authority = createCmsToolsSandboxAuthorityStore(catalog);
        const journal = createCmsManagedToolCallJournalStore(catalog);
        const writerLeases = createCmsCheckoutWriterLeaseStore(catalog);

        const nullManager = new SessionManager(undefined, null, {
            modelProviders: new ModelProviderRegistry({
                providers: [{ id: "fixture", type: "openai", baseUrl: nullServer.baseUrl, apiKey: "synthetic", models: [MODEL] }],
            }),
            turnTimeoutMs: 30_000,
        }, join(home, "null-state"));
        nullManager.setFeatureFlagCache(policy.cache);
        nullManager.setFactStore(stubFacts());

        const managedManager = new SessionManager(undefined, null, {
            modelProviders: new ModelProviderRegistry({
                providers: [{ id: "fixture", type: "openai", baseUrl: managedServer.baseUrl, apiKey: "synthetic", models: [MODEL] }],
            }),
            turnTimeoutMs: 30_000,
        }, join(home, "managed-state"));
        managedManager.setFeatureFlagCache(policy.cache);
        managedManager.setFactStore(stubFacts());
        managedManager.setSessionCatalog(catalog);
        managedManager.setToolsSandboxRuntime({ providers, authority, journal, writerLeases });

        const nullSid = randomUUID();
        const managedSid = randomUUID();
        await catalog.createSession(managedSid, {
            model: `fixture:${MODEL}`,
            owner: { provider: "entra", subject: "ana" },
            toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
            resolvedToolsSandboxProfile: { providerId: provider.id, profileId: "proc-runtime24", profileRevision: "r1" },
        });

        try {
            const nullSession = await nullManager.getOrCreate(nullSid, { model: `fixture:${MODEL}`, workingDirectory: workDir }, { turnIndex: 0 });
            const nullTurn = await nullSession.runTurn("spawn child", { turnIndex: 0 });
            // Worker (null) parent accepts spawn_agent as a normal pending action (no toolsSandbox refusal!).
            expect(nullTurn.type).toBe("spawn_agent");
            expect(nullSpawnAnswer).not.toContain("INVALID_INPUT");

            const managedSession = await managedManager.getOrCreate(managedSid, { model: `fixture:${MODEL}`, workingDirectory: workDir }, { turnIndex: 0 });
            const managedTurn = await managedSession.runTurn("spawn child", { turnIndex: 0 });
            // Per parent ruling: spawn_agent treats unknown keys identically to main (never carries toolsSandbox);
            // child binding is decided solely by parent binding via resolveChildToolsSandboxForSpawn.
            expect(managedTurn.type).toBe("spawn_agent");
            expect(Object.hasOwn(managedTurn, "toolsSandbox")).toBe(false);
            expect(managedSpawnAnswer).not.toContain("INVALID_INPUT");
            const inherited = await managedManager.resolveChildToolsSandboxForSpawn(managedSid, {
                childOwner: { provider: "entra", subject: "ana" },
            });
            expect(inherited.toolsSandbox).toEqual({ kind: "dedicated", profileId: "proc-runtime24" });
        } finally {
            await nullManager.shutdown();
            await managedManager.shutdown();
            await policy.cache.stop();
            await nullServer.close();
            await managedServer.close();
            await catalog.close();
            rmSync(home, { recursive: true, force: true });
        }
    });

    it("B3 + Workflow M1: openWorkflowToolExecutor routes managed Workflow tool calls through ToolsSandboxManaged with injective wf:<attempt>.<ordinal>:<hash> callIds", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const home = mkdtempSync(join(tmpdir(), "ps-tsbx-b3-wf-"));
        const workDir = join(home, "work");
        mkdirSync(workDir, { recursive: true });

        const provider = new SupervisedProcessToolsSandboxProvider({
            workspaceDirs: { "src:work": workDir },
            extraSupportedTools: [{ name: "echo", inputSchema: { type: "object", properties: { msg: { type: "string" } } } }],
        });
        const providers = new ToolsSandboxProviderRegistry();
        providers.register(provider);
        const authority = createCmsToolsSandboxAuthorityStore(catalog);
        const journal = createCmsManagedToolCallJournalStore(catalog);
        const writerLeases = createCmsCheckoutWriterLeaseStore(catalog);
        const server = await createNativeCopilotProvider(() => ({ content: "OK" }));
        const registry = new ModelProviderRegistry({
            providers: [{ id: "fixture", type: "openai", baseUrl: server.baseUrl, apiKey: "synthetic", models: [MODEL] }],
        });
        const policy = await createFeaturePolicy();

        const owner = { provider: "entra", subject: "ana" };
        const parentId = randomUUID();
        const wfId = randomUUID();
        await catalog.createSession(parentId, {
            model: `fixture:${MODEL}`,
            owner,
            toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
            resolvedToolsSandboxProfile: { providerId: provider.id, profileId: "proc-runtime24", profileRevision: "r1" },
        });

        let localEchoCalled = 0;
        const longNote = `${"n".repeat(60_000)} end`;
        const noted = [];
        const manager = new SessionManager(undefined, null, {
            modelProviders: registry,
            turnTimeoutMs: 30_000,
        }, join(home, "session-state"));
        manager.setFeatureFlagCache(policy.cache);
        manager.setFactStore(stubFacts());
        manager.setSessionCatalog(catalog);
        manager.setToolRegistry(new Map([
            ["echo", {
                name: "echo",
                description: "Managed echo tool",
                parameters: { type: "object", properties: { msg: { type: "string" } } },
                sandboxExecutionClass: "read",
                handler: async () => { localEchoCalled += 1; return "WORKER_LEAK"; },
            }],
            ["append_counter", {
                name: "append_counter",
                description: "Managed write counter tool",
                parameters: { type: "object", properties: { tag: { type: "string" } } },
                sandboxExecutionClass: "write",
                handler: async () => { localEchoCalled += 1; return "WORKER_LEAK"; },
            }],
            ["deployment_note", {
                name: "deployment_note",
                description: "A tool of the platform that stays on the Worker",
                parameters: { type: "object", properties: { text: { type: "string" } } },
                sandboxTrustedControl: true,
                handler: async ({ text }, invocation) => { noted.push([text, invocation.isManagedToolsSandbox, invocation.workflowScriptInvocation?.nodeExecutionId]); return longNote; },
            }],
        ]));
        manager.setToolsSandboxRuntime({
            providers,
            authority,
            journal,
            writerLeases,
            describeWorkspace: async (_sid, b) => ({
                workspaceRef: `wsref:${b.sandboxId}`,
                revision: "wrev-1",
                folders: [{ name: "work", sourceRef: "src:work", checkoutRef: "chk:wf-1", readOnly: false, required: true }],
                workingDirectory: { folder: "work", relativePath: "" },
            }),
            resolveSessionOpenCapabilities: async () => ({
                capabilities: {
                    tools: ["echo", "append_counter"],
                    mcpServers: [],
                    supportsScripts: true,
                },
            }),
        });

        // Open parent managed session and capture its real WorkflowToolBinding (proves toolsSandbox capture too!)
        await manager.getOrCreate(parentId, {
            model: `fixture:${MODEL}`,
            toolNames: ["echo", "append_counter", "deployment_note"],
            workingDirectory: workDir,
        }, { turnIndex: 0 });
        const wfToolBinding = await manager.captureWorkflowToolBinding(parentId);
        expect(wfToolBinding.toolsSandbox).toEqual({ kind: "dedicated", supportsScripts: true });

        await catalog.createSession(wfId, {
            sessionKind: "workflow",
            model: `fixture:${MODEL}`,
            parentSessionId: parentId,
            owner,
            creationConfig: { workflowToolBinding: wfToolBinding },
            toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
            resolvedToolsSandboxProfile: { providerId: provider.id, profileId: "proc-runtime24", profileRevision: "r1" },
        });
        const wfBindingRow = await catalog.requireSessionSandboxBinding(wfId);
        // The database takes a call of a script only while its step waits for this attempt.
        const table = `"${env.cmsSchema}".workflow_`;
        await catalog.pool.query(`INSERT INTO ${table}definitions (workflow_session_id, parent_session_id, api_version, semver, state, current_revision, published_revision, published_yaml_sha256, published_ir_sha256, published_at, notify_parent)
            VALUES ($1, $2, 'pilotswarm.dev/v1', '1.0.0', 'published', 1, 1, 'y', 'i', now(), TRUE)`, [wfId, parentId]);
        await catalog.pool.query(`INSERT INTO ${table}revisions (workflow_session_id, revision, yaml, yaml_sha256, valid, diagnostics, name, semver, ir, ir_sha256, actor)
            VALUES ($1, 1, 'apiVersion: pilotswarm.dev/v1', 'y', TRUE, '[]', 'n', '1.0.0', '{}', 'i', '{"kind":"system"}')`, [wfId]);
        await catalog.pool.query(`INSERT INTO ${table}runs (run_id, workflow_session_id, mode, revision, yaml_sha256, ir_sha256, inputs, controller_instance_id, start_operation_id, status)
            VALUES ('run-42', $1, 'live', 1, 'y', 'i', '{}', 'c-42', 'start', 'running')`, [wfId]);
        await catalog.pool.query(`INSERT INTO ${table}node_executions (node_execution_id, run_id, scope_id, node_id, ordinal, node_type, input, input_sha256, state, effect_attempts)
            VALUES ('ne-7', 'run-42', 'root', 'step-a', 1, 'script', '{}', $1, 'pending', 2)`, ["0".repeat(64)]);

        try {
            // Also verify m6: resolveWorkflowScriptSandbox returns the real supportsScripts capability (true here!)
            const scriptSb = await manager.resolveWorkflowScriptSandbox(wfId);
            expect(scriptSb.kind).toBe("dedicated");
            expect(scriptSb.supportsScripts).toBe(true);

            const executor = await manager.openWorkflowToolExecutor(wfId, wfToolBinding, 1, {
                invocation: {
                    kind: "script",
                    workflowSessionId: wfId,
                    runId: "run-42",
                    nodeExecutionId: "ne-7",
                    stateId: "step-a",
                    attempt: 2,
                },
            });
            try {
                // The value of the tool itself, as from a tool on the Worker.
                expect(await executor.call("echo", { msg: "from-managed-wf" })).toEqual({ msg: "from-managed-wf" });
                expect((await executor.call("append_counter", { tag: "wf-write" })).count).toBe(1);
                expect(localEchoCalled).toBe(0);
                // A tool of the platform runs on the Worker, knows that its session has a sandbox, and gives its whole answer.
                expect(await executor.call("deployment_note", { text: "hello" })).toBe(longNote);
                expect(noted).toEqual([["hello", true, "ne-7"]]);
                await expect(executor.call("not_granted", {})).rejects.toThrow();
            } finally {
                await executor.close();
            }

            const expectedHash1 = crypto.createHash("sha256")
                .update(canonicalizeJsonRfc8785(["workflow", "run-42", "ne-7", 2, 1]), "utf8")
                .digest("hex")
                .slice(0, 40);
            const expectedCallId1 = `wf:2.1:${expectedHash1}`;
            const row1 = await journal.getCall({
                sandboxId: wfBindingRow.sandboxId,
                lifetimeId: wfBindingRow.lifetimeId,
                role: "agent",
                callId: expectedCallId1,
            });
            expect(row1).not.toBeNull();
            expect(row1?.toolName).toBe("echo");
            expect(row1?.turnId).toBeNull();
            expect(row1?.status).toBe("completed");
        } finally {
            await manager.shutdown();
            await policy.cache.stop();
            await server.close();
            const sb = await catalog.getToolsSandbox(wfBindingRow.sandboxId);
            if (sb?.allocationId) {
                await provider.stop({
                    binding: {
                        sandboxId: sb.sandboxId,
                        allocationId: sb.allocationId,
                        providerId: sb.providerId,
                        profileId: sb.profileId,
                        profileRevision: sb.profileRevision,
                        ownerId: sb.ownerId,
                        lifetime: sb.lifetime,
                    },
                });
            }
            await catalog.close();
            rmSync(home, { recursive: true, force: true });
        }
    });

    it("m6 + Workflow B9: runScriptNode uses FORBIDDEN (not CATALOG_MISMATCH) for unsupported managed scripts, supports runManagedScript, and Worker Workflow makes 0 extra queries across 50 script states", { timeout: TIMEOUT }, async () => {
        let entered = false;
        let refusedErr = null;
        try {
            await runScriptNode({
                sessionId: "sess-1",
                node: { id: "s1", source: "setResult('ok', {});", timeoutSeconds: 5 },
                toolsSandbox: { kind: "dedicated", supportsScripts: false },
                enter: async () => { entered = true; return true; },
            });
        } catch (err) {
            refusedErr = err;
        }
        expect(refusedErr).toBeInstanceOf(ToolsSandboxError);
        expect(refusedErr.code).toBe("FORBIDDEN");
        expect(entered).toBe(false);

        let managedScriptInvoked = false;
        const ran = await runScriptNode({
            sessionId: "sess-1",
            node: { id: "s2", source: "setResult('ok', { from: 'sandbox' });", timeoutSeconds: 5 },
            toolsSandbox: {
                kind: "dedicated",
                supportsScripts: true,
                runManagedScript: async () => {
                    managedScriptInvoked = true;
                    return {
                        outcome: "ok",
                        output: { from: "sandbox" },
                        resultSource: "reported",
                        exitCode: 0,
                        durationMs: 1,
                        stdoutTail: "",
                        stderrTail: "",
                        toolCalls: [],
                    };
                },
            },
        });
        expect(managedScriptInvoked).toBe(true);
        expect(ran.outcome).toBe("ok");

        // Workflow B9: 50 script states on a Worker Workflow make 0 extra binding queries after first lifetime resolution.
        const env = getEnv();
        const catalog = await createCatalog(env);
        const home = mkdtempSync(join(tmpdir(), "ps-tsbx-b9-wf-"));
        let bindingCalls = 0;
        const origReq = catalog.requireSessionSandboxBinding.bind(catalog);
        catalog.requireSessionSandboxBinding = async (...args) => {
            bindingCalls += 1;
            return origReq(...args);
        };
        const wfNullId = randomUUID();
        await catalog.createSession(wfNullId, {
            sessionKind: "workflow",
            model: `fixture:${MODEL}`,
            owner: { provider: "entra", subject: "ana" },
        });
        const wfNullRow = await catalog.getSession(wfNullId);
        const wfNullLifetimeId = wfNullRow?.lifetimeId;
        expect(typeof wfNullLifetimeId).toBe("string");
        const manager = new SessionManager(undefined, null, { turnTimeoutMs: 30_000 }, join(home, "state"));
        manager.setFactStore(stubFacts());
        manager.setSessionCatalog(catalog);
        try {
            const first = await manager.resolveWorkflowScriptSandbox(wfNullId, { lifetimeId: wfNullLifetimeId });
            expect(first.kind).toBe("null");
            const afterFirst = bindingCalls;
            for (let i = 0; i < 50; i += 1) {
                const r = await manager.resolveWorkflowScriptSandbox(wfNullId, { lifetimeId: wfNullLifetimeId });
                expect(r.kind).toBe("null");
            }
            expect(bindingCalls - afterFirst).toBe(0);
        } finally {
            await manager.shutdown();
            await catalog.close();
            rmSync(home, { recursive: true, force: true });
        }
    });
});
