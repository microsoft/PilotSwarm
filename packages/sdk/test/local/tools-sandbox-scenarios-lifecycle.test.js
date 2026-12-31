/**
 * ToolsSandbox End-to-End Scenarios — Part 4 Lifecycle, Recovery & Isolation (L1..L9).
 *
 * Real startup paths only: real PilotSwarmWorker, SessionManager, PortalRuntime + HTTP
 * router, example repository service, SupervisedProcessToolsSandboxProvider (strict
 * catalog + envelope + ref validation, zero catalog substitution), PostgreSQL 16, and
 * scripted model issuing genuine Copilot SDK tool calls.
 *
 * Run all:
 *   npm exec --workspace=packages/sdk -- vitest run test/local/tools-sandbox-scenarios-lifecycle.test.js
 * Run one step:
 *   npm exec --workspace=packages/sdk -- vitest run test/local/tools-sandbox-scenarios-lifecycle.test.js -t "L1:"
 */
import "../helpers/tools-sandbox-on.js";
import { describe, expect, it, vi } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { useSuiteEnv } from "../helpers/local-env.js";
import { ToolsSandboxProviderError } from "../../dist/index.js";
import {
    FIXTURE_PROVIDER,
    FIXTURE_QUALIFIED_MODEL,
} from "../helpers/scripted-workers.js";
import {
    ALICE_PRINCIPAL,
    BOB_PRINCIPAL,
    startScenarioStack,
} from "../helpers/tools-sandbox-scenario-harness.mjs";

const getEnv = useSuiteEnv(import.meta.url);
const CUT = "This command was cut before it gave a result. It may have run completely, in part or not at all. Check what it did before you run it again.";
const TIMEOUT = 180_000;

function sha256File(filePath) {
    return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

async function queryBindingAndSandbox(sqlPool, cmsSchema, sessionId) {
    const { rows: [b] } = await sqlPool.query(
        `SELECT * FROM "${cmsSchema}".session_sandbox_bindings WHERE session_id = $1`,
        [sessionId],
    );
    let sb = null;
    if (b?.sandbox_id) {
        const { rows: [s] } = await sqlPool.query(
            `SELECT * FROM "${cmsSchema}".tools_sandboxes WHERE sandbox_id = $1`,
            [b.sandbox_id],
        );
        sb = s ?? null;
    }
    return { binding: b ?? null, sandbox: sb };
}

describe("ToolsSandbox Scenarios — Part 4 Lifecycle, Recovery & Isolation (L1..L9)", () => {
    it("L1: Durable wait (dehydrate & resume) preserves allocation, scratch marker, and does not perform a second acquire", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const marker = `l1-scratch-${crypto.randomUUID().slice(0, 8)}`;
        let waitFired = false;

        const stack = await startScenarioStack(env, {
            respond: (_body, position) => {
                const latest = String(position.lastUserText ?? "");
                if (latest.includes("wait is now complete")) {
                    if (position.step === 0) {
                        return {
                            tools: [{
                                name: "bash",
                                args: {
                                    command: `echo READ:$(cat "$SANDBOX_SCRATCH/l1-marker.txt"):$SANDBOX_ALLOC_ID`,
                                    description: "read scratch marker after resume",
                                },
                            }],
                        };
                    }
                    return { content: `L1_RESUMED:${position.toolResults.join("|")}` };
                }
                if (latest.includes("L1_START")) {
                    if (position.step === 0) {
                        return {
                            tools: [{
                                name: "bash",
                                args: {
                                    command: `printf '%s' '${marker}' > "$SANDBOX_SCRATCH/l1-marker.txt" && echo WROTE:$SANDBOX_ALLOC_ID`,
                                    description: "write scratch marker",
                                },
                            }],
                        };
                    }
                    if (position.step === 1) {
                        waitFired = true;
                        return {
                            tools: [{
                                name: "wait",
                                args: { seconds: 32, reason: "L1 durable wait dehydration" },
                            }],
                        };
                    }
                    return { content: "L1_WAIT_TURN_DONE" };
                }
                return { content: "OK" };
            },
        });

        try {
            fs.mkdirSync(path.join(stack.sharedRoot, "l1-plain"), { recursive: true });
            const created = await stack.call("createSession", {
                model: FIXTURE_QUALIFIED_MODEL,
                workspace: { root: "shared", folder: "l1-plain" },
                toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
            });
            const sid = created.sessionId;

            await stack.call("sendMessage", { sessionId: sid, prompt: "L1_START" });
            // Wait until the resumed assistant message containing L1_RESUMED arrives!
            const deadline = Date.now() + 75_000;
            let resumedContent = null;
            let sawWaitState = false;
            while (Date.now() < deadline) {
                const sess = await stack.portal.transport.mgmt.getSession(sid);
                const st = sess?.status ?? sess?.state;
                if (st === "waiting") sawWaitState = true;
                const events = await stack.portal.transport.mgmt.getSessionEvents(sid, 0, 200);
                const match = [...events].reverse().find(
                    (e) => e.eventType === "assistant.message" && String(e.data?.content ?? "").includes("L1_RESUMED:"),
                );
                if (match && (st === "idle" || st === "completed")) {
                    resumedContent = String(match.data.content);
                    break;
                }
                if (st === "failed" || st === "error") {
                    throw new Error(`L1 session failed: ${sess?.error ?? sess?.lastError}`);
                }
                await new Promise((r) => setTimeout(r, 150));
            }
            expect(resumedContent, `L1 did not resume cleanly (sawWaitState=${sawWaitState})`).not.toBeNull();
            expect(sawWaitState, "L1 should have entered durable waiting state").toBe(true);
            const { sandbox } = await queryBindingAndSandbox(stack.sqlPool, env.cmsSchema, sid);
            expect(sandbox?.allocation_id).toBeTruthy();
            expect(resumedContent).toContain(`READ:${marker}:${sandbox.allocation_id}`);

            const agentAcquires = stack.provider.observedAcquires.filter(
                (a) => a.sessionId === sid && a.role === "agent",
            );
            expect(agentAcquires.length, `expected 1 acquire across wait/resume, got ${JSON.stringify(agentAcquires)}`).toBe(1);
            expect(new Set(agentAcquires.map((a) => a.allocationId)).size).toBe(1);
        } finally {
            await stack.stop();
        }
    });

    it("L2: Dedicated parent spawns durable child -> child gets OWN new Dedicated sandbox with exact parent provider/profile/revision; complete_agent leaves child compute running today", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        let childSessionId = null;

        const stack = await startScenarioStack(env, {
            respond: (_body, position) => {
                const latest = String(position.lastUserText ?? "");
                if (latest.includes("L2_PARENT_RUN")) {
                    if (position.step === 0) {
                        return {
                            tools: [{
                                name: "bash",
                                args: { command: "echo PARENT_ALLOC:$SANDBOX_ALLOC_ID", description: "parent probe" },
                            }],
                        };
                    }
                    if (position.step === 1) {
                        return {
                            tools: [{
                                name: "spawn_agent",
                                args: {
                                    task: "L2_CHILD_WORK",
                                    contract: { purpose: "L2 child sandbox check", wakeOn: "material_change" },
                                },
                            }],
                        };
                    }
                    if (position.step === 2) {
                        const spawnOut = String(position.toolResults[0] ?? "");
                        const m = spawnOut.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
                        if (m) childSessionId = m[0];
                        return { content: `L2_PARENT_SPAWNED:${childSessionId ?? "none"}` };
                    }
                    return { content: `L2_PARENT_SPAWNED:${childSessionId ?? "none"}` };
                }
                if (latest.includes("L2_CHILD_RESULT")) {
                    return { content: `L2_PARENT_GOT_CHILD:${latest}` };
                }
                if (latest.includes("L2_CHILD_WORK")) {
                    if (position.step === 0) {
                        return {
                            tools: [{
                                name: "bash",
                                args: { command: "echo CHILD_ALLOC:$SANDBOX_ALLOC_ID", description: "child sandbox probe" },
                            }],
                        };
                    }
                    return { content: `L2_CHILD_RESULT:${position.toolResults.join("|")}` };
                }
                if (latest.includes("L2_PARENT_COMPLETE_CHILD")) {
                    if (position.step === 0 && childSessionId) {
                        return {
                            tools: [{
                                name: "complete_agent",
                                args: { agent_id: childSessionId },
                            }],
                        };
                    }
                    return { content: `L2_COMPLETED_CHILD:${position.toolResults.join("|")}` };
                }
                return { content: "OK" };
            },
        });

        try {
            fs.mkdirSync(path.join(stack.sharedRoot, "l2-plain"), { recursive: true });
            const parent = await stack.call("createSession", {
                model: FIXTURE_QUALIFIED_MODEL,
                workspace: { root: "shared", folder: "l2-plain" },
                toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
            });
            const parentSid = parent.sessionId;

            await stack.call("sendMessage", { sessionId: parentSid, prompt: "L2_PARENT_RUN" });
            // Wait until child exists, finishes its shell turn, and parent finishes its turn.
            const deadline = Date.now() + 60_000;
            let parentText = "";
            let childReplyText = "";
            while (Date.now() < deadline) {
                if (!childSessionId) {
                    const { rows } = await stack.sqlPool.query(
                        `SELECT session_id FROM "${env.cmsSchema}".sessions WHERE parent_session_id = $1`,
                        [parentSid],
                    );
                    if (rows[0]?.session_id) childSessionId = rows[0].session_id;
                }
                if (childSessionId && !childReplyText) {
                    const cEvents = await stack.portal.transport.mgmt.getSessionEvents(childSessionId, 0, 200);
                    const cMsg = [...cEvents].reverse().find((e) => e.eventType === "assistant.message");
                    if (cMsg) childReplyText = String(cMsg.data?.content ?? "");
                }
                const events = await stack.portal.transport.mgmt.getSessionEvents(parentSid, 0, 200);
                const msg = [...events].reverse().find(
                    (e) => e.eventType === "assistant.message" && String(e.data?.content ?? "").includes("L2_PARENT_GOT_CHILD:"),
                );
                if (msg) parentText = String(msg.data.content);
                if (childSessionId && childReplyText && parentText) break;
                await new Promise((r) => setTimeout(r, 150));
            }
            expect(childSessionId, "child session was not spawned").toBeTruthy();
            const childSessDiag = await stack.portal.transport.mgmt.getSession(childSessionId);
            const parentInfo = await queryBindingAndSandbox(stack.sqlPool, env.cmsSchema, parentSid);
            const childInfo = await queryBindingAndSandbox(stack.sqlPool, env.cmsSchema, childSessionId);

            // Child got its OWN NEW Dedicated sandbox with parent's exact provider/profile/revision (never Worker!)
            expect(childInfo.binding?.kind).toBe("dedicated");
            expect(childInfo.binding?.sandbox_id).toBeTruthy();
            expect(childInfo.binding?.sandbox_id).not.toBe(parentInfo.binding?.sandbox_id);
            expect(
                childInfo.sandbox?.allocation_id,
                `child allocation_id null; childState=${childSessDiag?.status ?? childSessDiag?.state} childErr=${childSessDiag?.error ?? childSessDiag?.lastError} childReply=${childReplyText}`,
            ).toBeTruthy();
            expect(childInfo.sandbox?.allocation_id).not.toBe(parentInfo.sandbox?.allocation_id);
            expect(childInfo.sandbox?.provider_id).toBe(parentInfo.sandbox?.provider_id);
            expect(childInfo.sandbox?.profile_id).toBe(parentInfo.sandbox?.profile_id);
            expect(childInfo.sandbox?.profile_revision).toBe(parentInfo.sandbox?.profile_revision);

            // Parent received child result via qualifying wake update.
            expect(childReplyText).toContain(`CHILD_ALLOC:${childInfo.sandbox.allocation_id}`);
            expect(parentText).toContain("L2_CHILD_RESULT");

            // Complete the child and inspect its sandbox compute_state.
            const maxParentSeq = (await stack.portal.transport.mgmt.getSessionEvents(parentSid, 0, 200))
                .reduce((m, e) => Math.max(m, Number(e.seq ?? 0)), 0);
            await stack.call("sendMessage", { sessionId: parentSid, prompt: "L2_PARENT_COMPLETE_CHILD" });
            await stack.waitForTurn(parentSid, maxParentSeq, 30_000);

            const completeDeadline = Date.now() + 20_000;
            let childState = null;
            while (Date.now() < completeDeadline) {
                const cs = await stack.portal.transport.mgmt.getSession(childSessionId);
                childState = cs?.status ?? cs?.state;
                if (childState === "completed") break;
                await new Promise((r) => setTimeout(r, 150));
            }
            expect(childState).toBe("completed");

            // Compute-stop Trigger (a): completing a Dedicated child transitions its sandbox
            // running -> stopping -> stopped (allocation_id = NULL) with 1 resource release!
            const stopDeadline = Date.now() + 15_000;
            let childAfterComplete = null;
            while (Date.now() < stopDeadline) {
                childAfterComplete = await queryBindingAndSandbox(stack.sqlPool, env.cmsSchema, childSessionId);
                if (childAfterComplete.sandbox?.compute_state === "stopped"
                    && childAfterComplete.sandbox?.allocation_id === null) break;
                await new Promise((r) => setTimeout(r, 150));
            }
            expect(childAfterComplete?.sandbox?.compute_state).toBe("stopped");
            expect(childAfterComplete?.sandbox?.allocation_id).toBeNull();
            const childResourceReleases = stack.provider.observedStops.filter(
                (r) => r.allocationId === childInfo.sandbox.allocation_id,
            );
            expect(childResourceReleases.length).toBe(1);
        } finally {
            await stack.stop();
        }
    });

    it("L3: Synchronous native task of a Dedicated parent runs in the parent's sandbox and channel", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const execLog = [];

        const stack = await startScenarioStack(env, {
            onToolExec: (e) => execLog.push(e),
            respond: (body, position) => {
                const userMsgs = (body.messages ?? []).filter((m) => m.role === "user");
                const latest = String(userMsgs[userMsgs.length - 1]?.content ?? "");
                if (latest.includes("L3_PARENT_NATIVE")) {
                    if (position.step === 0) {
                        return {
                            tools: [{
                                name: "task",
                                args: {
                                    agent_type: "swarm-task",
                                    name: "l3-native-worker",
                                    description: "Run shell inside parent sandbox",
                                    mode: "sync",
                                    prompt: "L3_NATIVE_CHILD_RUN",
                                },
                            }],
                        };
                    }
                    return { content: `L3_PARENT_RESULT:${position.toolResults.join("|")}` };
                }
                if (latest.includes("L3_NATIVE_CHILD_RUN")) {
                    if (position.step === 0) {
                        return {
                            tools: [{
                                name: "bash",
                                args: {
                                    command: "echo L3_NATIVE_OK:$SANDBOX_ALLOC_ID > l3-native.txt && cat l3-native.txt",
                                    description: "native task writes in parent sandbox",
                                },
                            }],
                        };
                    }
                    return { content: `L3_NATIVE_DONE:${position.toolResults.join("|")}` };
                }
                return { content: "OK" };
            },
        });

        try {
            const plainDir = path.join(stack.sharedRoot, "l3-plain");
            fs.mkdirSync(plainDir, { recursive: true });
            const created = await stack.call("createSession", {
                model: FIXTURE_QUALIFIED_MODEL,
                workspace: { root: "shared", folder: "l3-plain" },
                toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
            });
            const sid = created.sessionId;

            await stack.call("sendMessage", { sessionId: sid, prompt: "L3_PARENT_NATIVE" });
            const turn = await stack.waitForTurn(sid, 0, 45_000);
            expect(turn.failed, `L3 failed: ${turn.error}`).not.toBe(true);

            const { binding, sandbox } = await queryBindingAndSandbox(stack.sqlPool, env.cmsSchema, sid);
            expect(sandbox?.allocation_id).toBeTruthy();

            // Native task's bash ran through the real invoke path on the PARENT's sandbox & channel!
            const bashExecs = execLog.filter((e) => e.name === "bash");
            expect(bashExecs.length).toBeGreaterThanOrEqual(1);
            for (const ex of bashExecs) {
                expect(ex.allocationId).toBe(sandbox.allocation_id);
                expect(ex.sandboxId).toBe(binding.sandbox_id);
                expect(ex.sessionId).toBe(sid);
                expect(ex.lifetimeId).toBe(binding.lifetime_id);
                expect(ex.role).toBe("agent");
            }

            // Control side sees the file written inside the parent's sandbox.
            expect(fs.readFileSync(path.join(plainDir, "l3-native.txt"), "utf8").trim())
                .toBe(`L3_NATIVE_OK:${sandbox.allocation_id}`);
            expect(turn.content).toContain(`L3_NATIVE_OK:${sandbox.allocation_id}`);

            // Zero extra sandboxes created.
            const { rows: allSandboxes } = await stack.sqlPool.query(
                `SELECT sandbox_id FROM "${env.cmsSchema}".tools_sandboxes`,
            );
            expect(allSandboxes.length).toBe(1);
        } finally {
            await stack.stop();
        }
    });

    it("L4a: Artifacts on Dedicated plain folder — shell write, write_artifact(fromFile), read_artifact(toFile), SHA-256 hashes equal", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        let sid = null;
        let plainDir = null;
        const payload = `l4a-dedicated-artifact-${crypto.randomUUID()}\n`;
        const collected = [];

        const stack = await startScenarioStack(env, {
            respond: (body, position) => {
                const userMsgs = (body.messages ?? []).filter((m) => m.role === "user");
                const latest = String(userMsgs[userMsgs.length - 1]?.content ?? "");
                if (latest.includes("L4A_RUN")) {
                    if (position.step > 0) collected.push(...position.toolResults);
                    if (position.step === 0) {
                        return {
                            tools: [{
                                name: "bash",
                                args: { command: `printf '%s' '${payload}' > l4-src.txt && ls -l l4-src.txt`, description: "write source file" },
                            }],
                        };
                    }
                    if (position.step === 1) {
                        return {
                            tools: [{
                                name: "write_artifact",
                                args: { filename: "l4a.txt", fromFile: path.join(plainDir, "l4-src.txt") },
                            }],
                        };
                    }
                    if (position.step === 2) {
                        return {
                            tools: [{
                                name: "read_artifact",
                                args: { sessionId: sid, filename: "l4a.txt", toFile: path.join(plainDir, "l4-dst.txt") },
                            }],
                        };
                    }
                    return { content: `L4A_DONE:${collected.join("|")}` };
                }
                return { content: "OK" };
            },
        });

        try {
            plainDir = path.join(stack.sharedRoot, "l4a-plain");
            fs.mkdirSync(plainDir, { recursive: true });
            const created = await stack.call("createSession", {
                model: FIXTURE_QUALIFIED_MODEL,
                workspace: { root: "shared", folder: "l4a-plain" },
                toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
            });
            sid = created.sessionId;

            await stack.call("sendMessage", { sessionId: sid, prompt: "L4A_RUN" });
            const turn = await stack.waitForTurn(sid, 0, 45_000);
            expect(turn.failed, `L4a failed: ${turn.error}`).not.toBe(true);
            expect(turn.content).not.toContain("PATH_OUTSIDE_WORKDIR");

            const srcPath = path.join(plainDir, "l4-src.txt");
            const dstPath = path.join(plainDir, "l4-dst.txt");
            expect(fs.existsSync(srcPath)).toBe(true);
            expect(fs.existsSync(dstPath)).toBe(true);
            expect(sha256File(dstPath)).toBe(sha256File(srcPath));
        } finally {
            await stack.stop();
        }
    });

    it("L4b: Artifacts on Shared sandbox checkout — shell write, write_artifact(fromFile), read_artifact(toFile), SHA-256 hashes equal (expected RED until workspace fix merges)", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        let sid = null;
        let sandboxCheckoutDir = null;
        const payload = `l4b-shared-artifact-${crypto.randomUUID()}\n`;
        const collected = [];

        const stack = await startScenarioStack(env, {
            respond: (body, position) => {
                const userMsgs = (body.messages ?? []).filter((m) => m.role === "user");
                const latest = String(userMsgs[userMsgs.length - 1]?.content ?? "");
                if (latest.includes("L4B_RUN")) {
                    if (position.step > 0) collected.push(...position.toolResults);
                    if (position.step === 0) {
                        return {
                            tools: [{
                                name: "bash",
                                args: { command: `printf '%s' '${payload}' > l4b-src.txt && ls -l l4b-src.txt`, description: "write source in checkout" },
                            }],
                        };
                    }
                    if (position.step === 1) {
                        return {
                            tools: [{
                                name: "write_artifact",
                                args: { filename: "l4b.txt", fromFile: path.join(sandboxCheckoutDir, "l4b-src.txt") },
                            }],
                        };
                    }
                    if (position.step === 2) {
                        return {
                            tools: [{
                                name: "read_artifact",
                                args: { sessionId: sid, filename: "l4b.txt", toFile: path.join(sandboxCheckoutDir, "l4b-dst.txt") },
                            }],
                        };
                    }
                    return { content: `L4B_DONE:${collected.join("|")}` };
                }
                return { content: "OK" };
            },
        });

        try {
            const box = await stack.call("createToolsSandbox", {
                name: "l4b-box",
                profileId: "proc-runtime24",
                idempotencyKey: "scen-l4b-box",
                workspace: { root: "git", folder: "app" },
            });
            sandboxCheckoutDir = path.join(stack.gitRoot, "sandboxes", box.sandboxId, "app");
            const created = await stack.call("createSession", {
                model: FIXTURE_QUALIFIED_MODEL,
                toolsSandbox: { kind: "shared", sandboxId: box.sandboxId },
            });
            sid = created.sessionId;

            await stack.call("sendMessage", { sessionId: sid, prompt: "L4B_RUN" });
            const turn = await stack.waitForTurn(sid, 0, 45_000);
            expect(turn.failed, `L4b failed: ${turn.error}`).not.toBe(true);
            expect(turn.content, `L4b artifact failure: ${turn.content}`).not.toContain("PATH_OUTSIDE_WORKDIR");

            const srcPath = path.join(sandboxCheckoutDir, "l4b-src.txt");
            const dstPath = path.join(sandboxCheckoutDir, "l4b-dst.txt");
            expect(fs.existsSync(dstPath), `L4b destination missing; turn=${turn.content}`).toBe(true);
            expect(sha256File(dstPath)).toBe(sha256File(srcPath));
        } finally {
            await stack.stop();
        }
    });

    it("L5: Worker restart while write is OPEN (pending) at drain cut — it goes on, runs once, and the next worker takes its result", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        let longCallStartedResolve;
        const longCallStarted = new Promise((res) => { longCallStartedResolve = res; });
        // Track EVERY callId whose arguments contain L5_LONG_MARKER (never overwrite on a second call).
        const markerCallIds = [];
        let plainDir = null;

        const stack = await startScenarioStack(env, {
            // An aborted signal of invoke only ends the wait of Worker 1. The command goes on, and its row stays `pending`.
            abortInvokeOnSignal: true,
            onToolExec: (ev) => {
                if (ev.name === "bash" && String(ev.arguments?.command ?? "").includes("L5_LONG_MARKER")) {
                    if (!markerCallIds.includes(ev.callId)) markerCallIds.push(ev.callId);
                    longCallStartedResolve();
                }
            },
            respond: (body, position) => {
                const userMsgs = (body.messages ?? []).filter((m) => m.role === "user");
                const latest = String(userMsgs[userMsgs.length - 1]?.content ?? "");
                if (latest.includes("Work in this session was interrupted.")) {
                    return { content: `L5_WENT_ON:${latest}` };
                }
                if (latest.includes("L5_LONG_WRITE")) {
                    if (position.step === 0) {
                        return {
                            tools: [{
                                name: "bash",
                                args: {
                                    // Append a counter line once so duplicate execution is observable on disk too.
                                    command: "sleep 12 && echo L5_LONG_MARKER >> l5-runs.txt && cat l5-runs.txt",
                                    description: "long running write call across worker restart",
                                },
                            }],
                        };
                    }
                    return { content: `L5_COMPLETED:${position.toolResults.join("|")}` };
                }
                if (latest.includes("L5_FOLLOWUP")) {
                    return { content: "L5_FOLLOWUP_OK" };
                }
                return { content: "OK" };
            },
        });

        try {
            plainDir = path.join(stack.sharedRoot, "l5-plain");
            fs.mkdirSync(plainDir, { recursive: true });
            const created = await stack.call("createSession", {
                model: FIXTURE_QUALIFIED_MODEL,
                workspace: { root: "shared", folder: "l5-plain" },
                toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
            });
            const sid = created.sessionId;

            await stack.call("sendMessage", { sessionId: sid, prompt: "L5_LONG_WRITE" });
            await Promise.race([
                longCallStarted,
                new Promise((_, rej) => setTimeout(() => rej(new Error("L5 long call did not start in time")), 25_000)),
            ]);

            // Stop Worker 1 and bring up Worker 2 WHILE the shell call is still running!
            await stack.restartWorker();

            // Snapshot the pending journal row before Worker 2 reconciles and overwrites `outcome`
            // with the settled provider result, proving the write was OPEN (`pending`) at the cut.
            const { rows: preReconcileRows } = await stack.sqlPool.query(
                `SELECT call_id, status, job_tree_state, exit_code, outcome, cancel_requested_at FROM "${env.cmsSchema}".managed_tool_calls
                  WHERE session_id = $1`,
                [sid],
            );

            const turn = await stack.waitForTurn(sid, 0, 60_000);
            expect(turn.timedOut, "L5 turn timed out after worker restart").not.toBe(true);

            // Critical v1 invariant: an OPEN write at the cut is NEVER invoked a second time
            // across ALL callIds whose arguments carry the marker!
            expect(markerCallIds.length, `expected 1 callId for L5_LONG_MARKER, got ${JSON.stringify(markerCallIds)}`).toBe(1);
            const totalMarkerInvokes = markerCallIds.reduce(
                (sum, cid) => sum + (stack.provider.invokeCountByCallId.get(cid) ?? 0),
                0,
            );
            expect(totalMarkerInvokes, `L5 open write invoked more than once across callIds=${JSON.stringify(markerCallIds)}`).toBe(1);
            const longCallId = markerCallIds[0];

            const runsFile = path.join(plainDir, "l5-runs.txt");
            const runsOnDisk = fs.existsSync(runsFile) ? fs.readFileSync(runsFile, "utf8") : "";

            const { rows: journalRows } = await stack.sqlPool.query(
                `SELECT call_id, status, job_tree_state, exit_code, outcome, cancel_requested_at FROM "${env.cmsSchema}".managed_tool_calls
                  WHERE session_id = $1`,
                [sid],
            );
            expect(journalRows.length, `expected exactly 1 managed_tool_calls row, got ${JSON.stringify(journalRows)}`).toBe(1);
            const longRow = journalRows[0];
            const preReconcileLongRow = preReconcileRows.find((r) => r.call_id === longCallId) ?? null;
            const cancelCount = stack.provider.cancelCountByCallId.get(longCallId) ?? 0;

            // 1. The shutdown ordered no end: the row was open, without a cancel mark.
            expect(preReconcileLongRow, JSON.stringify(preReconcileRows)).toMatchObject({ status: "pending", cancel_requested_at: null });
            expect(cancelCount).toBe(0);
            // 2. The command ran to its end, once.
            expect(turn.failed, `L5 turn unexpectedly failed: ${turn.error}`).not.toBe(true);
            expect(longRow).toMatchObject({ call_id: longCallId, status: "completed", job_tree_state: "exited", exit_code: 0 });
            expect(runsOnDisk).toBe("L5_LONG_MARKER\n");
            // 3. The turn goes on with its result.
            expect(turn.content).toContain("L5_WENT_ON:");
            expect(turn.content).toContain("- bash, completed, exit code 0\n");
        } finally {
            await stack.stop();
        }
    });

    it("L5b: Worker restart after a write SETTLED before the cut — the replay names the write, and it runs once", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        let step1ReachedResolve;
        const step1Reached = new Promise((res) => { step1ReachedResolve = res; });
        let releaseBlockedStep1;
        const blockedStep1 = new Promise((res) => { releaseBlockedStep1 = res; });
        let step1VisitCount = 0;
        // Track EVERY callId whose arguments contain L5B_SETTLED_MARKER (never overwrite).
        const markerCallIds = [];
        let plainDir = null;

        const stack = await startScenarioStack(env, {
            onToolExec: (ev) => {
                if (ev.name === "bash" && String(ev.arguments?.command ?? "").includes("L5B_SETTLED_MARKER")) {
                    if (!markerCallIds.includes(ev.callId)) markerCallIds.push(ev.callId);
                }
            },
            respond: async (body, position) => {
                const userMsgs = (body.messages ?? []).filter((m) => m.role === "user");
                const latest = String(userMsgs[userMsgs.length - 1]?.content ?? "");
                if (latest.includes("Work in this session was interrupted.")) {
                    return { content: `L5B_REPLAYED:${latest}` };
                }
                if (latest.includes("L5B_SETTLED_WRITE")) {
                    if (position.step === 0) {
                        return {
                            tools: [{
                                name: "bash",
                                args: {
                                    command: "echo L5B_SETTLED_MARKER >> l5b-runs.txt && cat l5b-runs.txt",
                                    description: "fast write that settles before worker restart",
                                },
                            }],
                        };
                    }
                    step1VisitCount += 1;
                    if (step1VisitCount === 1) {
                        // Step 0's write is now durably settled (`completed`, exit 0) while Turn 0.0
                        // is still in flight on Worker 1. Hold Step 1 until the drain cut ends Worker 1.
                        step1ReachedResolve();
                        await blockedStep1;
                    }
                    return { content: `L5B_REPLAYED:${position.toolResults.join("|")}` };
                }
                return { content: "OK" };
            },
        });

        try {
            plainDir = path.join(stack.sharedRoot, "l5b-plain");
            fs.mkdirSync(plainDir, { recursive: true });
            const created = await stack.call("createSession", {
                model: FIXTURE_QUALIFIED_MODEL,
                workspace: { root: "shared", folder: "l5b-plain" },
                toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
            });
            const sid = created.sessionId;

            await stack.call("sendMessage", { sessionId: sid, prompt: "L5B_SETTLED_WRITE" });
            await Promise.race([
                step1Reached,
                new Promise((_, rej) => setTimeout(() => rej(new Error("L5b step 1 was not reached in time")), 25_000)),
            ]);

            // Prove deterministically that the write ALREADY settled (`completed`, exit 0) and wrote
            // 1 line on disk BEFORE Worker 1 is cut.
            const runsFile = path.join(plainDir, "l5b-runs.txt");
            expect(fs.existsSync(runsFile), "L5b pre-cut l5b-runs.txt must already exist").toBe(true);
            const preCutLines = fs.readFileSync(runsFile, "utf8").trim().split("\n").filter(Boolean);
            expect(preCutLines, `L5b pre-cut file must have 1 line, got ${JSON.stringify(preCutLines)}`).toEqual(["L5B_SETTLED_MARKER"]);
            const { rows: preCutRows } = await stack.sqlPool.query(
                `SELECT call_id, status, job_tree_state, exit_code FROM "${env.cmsSchema}".managed_tool_calls
                  WHERE session_id = $1`,
                [sid],
            );
            expect(preCutRows.length).toBe(1);
            expect(preCutRows[0].status).toBe("completed");
            expect(preCutRows[0].job_tree_state).toBe("exited");
            expect(preCutRows[0].exit_code).toBe(0);

            // Cut Worker 1 while Step 1 is still open (before Turn 0.0 commits) and start Worker 2.
            await stack.restartWorker();
            releaseBlockedStep1();

            const turn = await stack.waitForTurn(sid, 0, 60_000);
            expect(turn.timedOut, "L5b turn timed out after worker restart").not.toBe(true);
            expect(turn.failed, `L5b turn unexpectedly failed: ${turn.error}`).not.toBe(true);
            expect(turn.content).toContain("L5B_REPLAYED:");
            expect(turn.content).toContain("L5B_SETTLED_MARKER");

            const totalMarkerInvokes = markerCallIds.reduce(
                (sum, cid) => sum + (stack.provider.invokeCountByCallId.get(cid) ?? 0),
                0,
            );
            const { rows: journalRows } = await stack.sqlPool.query(
                `SELECT call_id, status, job_tree_state, exit_code FROM "${env.cmsSchema}".managed_tool_calls
                  WHERE session_id = $1 ORDER BY created_at ASC`,
                [sid],
            );
            const runsFileExists = fs.existsSync(runsFile);
            const runsFileLines = runsFileExists
                ? fs.readFileSync(runsFile, "utf8").trim().split("\n").filter(Boolean)
                : [];

            console.log(`[L5b-settled-before-cut] ${JSON.stringify({
                path: "settled-before-cut",
                totalMarkerInvokes,
                callIds: markerCallIds,
                journalCount: journalRows.length,
                fileLineCount: runsFileLines.length,
            })}`);

            // Worker 2 runs the model again, and the model knows the write that settled before the cut.
            expect(markerCallIds.length, `expected 1 callId, got ${JSON.stringify(markerCallIds)}`).toBe(1);
            expect(totalMarkerInvokes, `expected 1 invocation across callIds=${JSON.stringify(markerCallIds)}`).toBe(1);
            expect(journalRows.length).toBe(1);
            for (const row of journalRows) {
                expect(row.status).toBe("completed");
                expect(row.job_tree_state).toBe("exited");
                expect(row.exit_code).toBe(0);
            }
            expect(runsFileExists, "L5b l5b-runs.txt must exist on disk").toBe(true);
            expect(runsFileLines).toEqual(["L5B_SETTLED_MARKER"]);
        } finally {
            releaseBlockedStep1?.();
            await stack.stop();
        }
    });

    it.each([
        ["Dedicated", "the pod is lost"], ["Shared, on a checkout", "the pod is lost"],
        ["Dedicated", "a person restarts the sandbox"], ["Shared, on a checkout", "a person restarts the sandbox"],
        // Such a command has a result, so it does not count as cut.
        ["Dedicated", "a person restarts the sandbox, and the old pod still answers"],
    ])("L6 (%s): %s during a command: the agent reads how it ended, and the same turn goes on in a new pod", { timeout: TIMEOUT }, async (kind, how) => {
        const env = getEnv();
        let lost = null;
        let session;
        let restarted;
        const results = [];
        const command = (text, description) => ({ tools: [{ name: "bash", args: { command: text, description } }] });
        const answers = how.endsWith("still answers");
        const openCommands = async () => (await stack.sqlPool.query(`SELECT 1 FROM "${env.cmsSchema}".managed_tool_calls WHERE session_id = $1 AND status = 'pending'`, [session])).rows.length;
        const stack = await startScenarioStack(env, {
            // The answer to the command is lost with the pod.
            wrapProvider: (provider) => Object.assign(Object.create(provider), { acquire: async (request) => {
                const handle = await provider.acquire(request);
                return { ...handle, sandbox: { ...handle.sandbox, invoke: async (call, signal) => {
                    const answer = await handle.sandbox.invoke(call, signal);
                    if (answers || !JSON.stringify(call.arguments ?? null).includes("L6_LOSE_ME")) return answer;
                    throw new ToolsSandboxProviderError({ code: "PROVIDER_UNAVAILABLE", retryable: true, message: "The connection broke." });
                } } };
            }, stop: async (request) => {
                const stopped = await provider.stop(request);
                // The stop kills the command, and the old pod answers. The pod is gone only when the worker has written that answer down:
                // the end of a pod closes each command that is still open as cut, so without this the first of the two would win.
                if (answers) await vi.waitFor(async () => expect(await openCommands()).toBe(0), { timeout: 30_000, interval: 20 });
                return stopped;
            } }),
            onToolExec: (ev) => {
                if (lost || !String(ev.arguments?.command ?? "").includes("L6_LOSE_ME")) return;
                lost = ev.allocationId;
                setTimeout(() => {
                    if (how === "the pod is lost") void stack.provider.simulateAllocationLost(ev.allocationId);
                    else restarted = stack.call("restartToolsSandbox", { sessionId: session }).catch((error) => error);
                }, 300);
            },
            respond: (_body, position) => {
                if (!String(position.lastUserText ?? "").includes("L6_GO")) return { content: "OK" };
                results.push(...position.toolResults);
                if (position.step === 0) return command("sleep 3 && echo L6_LOSE_ME > l6.txt", "write while the pod is lost");
                if (position.step === 1) return command("echo L6_LATER_CALL", "the next command");
                return { content: results.join("|") };
            },
        });
        try {
            fs.mkdirSync(path.join(stack.sharedRoot, "l6-plain"), { recursive: true });
            const box = kind === "Dedicated" ? null : await stack.call("createToolsSandbox", { name: "l6-box", profileId: "proc-runtime24", idempotencyKey: "scen-l6", workspace: { root: "git", folder: "app" } });
            const { sessionId } = await stack.call("createSession", { model: FIXTURE_QUALIFIED_MODEL, ...(box ? { toolsSandbox: { kind: "shared", sandboxId: box.sandboxId } }
                : { workspace: { root: "shared", folder: "l6-plain" }, toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" } }) });

            session = sessionId;
            await stack.call("sendMessage", { sessionId, prompt: "L6_GO" });
            const turn = await stack.waitForTurn(sessionId, 0, 60_000);
            expect(turn.failed || turn.timedOut, turn.error).toBeFalsy();
            expect(lost).toBeTruthy();
            if (how !== "the pod is lost") expect(await restarted).toMatchObject({ state: "running", endedCalls: [{ sessionId, toolName: "bash" }] });
            // The command waits for the release of its pod, which proves its end.
            expect(turn.content).toContain(answers ? "\"exitCode\":137" : CUT);
            expect(turn.content).toContain("L6_LATER_CALL");
            expect(turn.content).toContain("Sandbox compute restarted after being stopped");

            const { sandbox } = await queryBindingAndSandbox(stack.sqlPool, env.cmsSchema, sessionId);
            expect(sandbox.compute_state).toBe("running");
            expect(sandbox.allocation_id).not.toBe(lost);
            // The chat shows one card for each command, with its end. The store and the running turn can both tell the end of a cut
            // command: the chat puts events together by these two IDs. An exit code is a result, as for any command.
            const cards = new Map();
            for (const { eventType, data } of turn.events) {
                if (/^tool\.execution_(start|complete)$/.test(eventType)) cards.set(`${data.durableSessionId} ${data.toolCallId}`, data);
            }
            expect([...cards.keys()].map((key) => key.split(" ")[0])).toEqual([sessionId, sessionId]);
            const [first, second] = cards.values();
            expect([first.success, second.success]).toEqual([answers, true]);
            expect(JSON.stringify(first)).toContain(answers ? "137" : CUT);
            // Its folder is free again.
            const { rows } = await stack.sqlPool.query(`SELECT * FROM "${env.cmsSchema}".checkout_writer_leases WHERE session_id = $1`, [sessionId]);
            expect(rows).toEqual([]);
        } finally {
            await stack.stop();
        }
    });

    it("L7: Delete paths — Dedicated session delete completes resource cleanup; Shared detach last member then delete completes resource -> workspace cleanup and removes checkout", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const stack = await startScenarioStack(env, {
            respond: (body, position) => {
                const userMsgs = (body.messages ?? []).filter((m) => m.role === "user");
                const latest = String(userMsgs[userMsgs.length - 1]?.content ?? "");
                if (latest.includes("L7_PING")) {
                    if (position.step === 0) {
                        return {
                            tools: [{
                                name: "bash",
                                args: { command: "echo L7_OK:$SANDBOX_ALLOC_ID", description: "acquire sandbox compute" },
                            }],
                        };
                    }
                    return { content: `L7_PONG:${position.toolResults.join("|")}` };
                }
                return { content: "OK" };
            },
        });

        try {
            // L7a: Dedicated session delete -> resource cleanup completes, compute_state === 'deleted'.
            fs.mkdirSync(path.join(stack.sharedRoot, "l7a-plain"), { recursive: true });
            const ded = await stack.call("createSession", {
                model: FIXTURE_QUALIFIED_MODEL,
                workspace: { root: "shared", folder: "l7a-plain" },
                toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
            });
            await stack.call("sendMessage", { sessionId: ded.sessionId, prompt: "L7_PING" });
            const tDed = await stack.waitForTurn(ded.sessionId, 0, 30_000);
            expect(tDed.failed).not.toBe(true);
            const dedBefore = await queryBindingAndSandbox(stack.sqlPool, env.cmsSchema, ded.sessionId);
            expect(dedBefore.sandbox?.compute_state).toBe("running");

            await stack.call("deleteSession", { sessionId: ded.sessionId });
            const dedDeadline = Date.now() + 25_000;
            let dedState = null;
            while (Date.now() < dedDeadline) {
                const { rows: [r] } = await stack.sqlPool.query(
                    `SELECT compute_state FROM "${env.cmsSchema}".tools_sandboxes WHERE sandbox_id = $1`,
                    [dedBefore.sandbox.sandbox_id],
                );
                dedState = r?.compute_state ?? null;
                if (dedState === "deleted") break;
                await new Promise((r) => setTimeout(r, 150));
            }
            expect(dedState).toBe("deleted");
            expect(
                stack.provider.observedStops.some(
                    (r) => r.allocationId === dedBefore.sandbox.allocation_id,
                ),
            ).toBe(true);

            // L7b: Shared sandbox -> detach last member -> sandbox & checkout remain -> delete sandbox -> resource then workspace cleanup complete -> checkout removed.
            const box = await stack.call("createToolsSandbox", {
                name: "l7b-shared",
                profileId: "proc-runtime24",
                idempotencyKey: "scen-l7b-shared",
                workspace: { root: "git", folder: "app" },
            });
            const sandboxCheckoutDir = path.join(stack.gitRoot, "sandboxes", box.sandboxId, "app");
            const mem = await stack.call("createSession", {
                model: FIXTURE_QUALIFIED_MODEL,
                toolsSandbox: { kind: "shared", sandboxId: box.sandboxId },
            });
            await stack.call("sendMessage", { sessionId: mem.sessionId, prompt: "L7_PING" });
            const tMem = await stack.waitForTurn(mem.sessionId, 0, 30_000);
            expect(tMem.failed).not.toBe(true);
            const boxRunning = await stack.call("getToolsSandbox", { sandboxId: box.sandboxId });
            expect(boxRunning.state).toBe("running");

            // Explicit detach via management API (not session delete).
            await stack.call("detachToolsSandboxSession", {
                sandboxId: box.sandboxId,
                sessionId: mem.sessionId,
                version: boxRunning.version,
            });
            const detachDeadline = Date.now() + 20_000;
            let detached = false;
            while (Date.now() < detachDeadline) {
                const { rows: [b] } = await stack.sqlPool.query(
                    `SELECT membership_state FROM "${env.cmsSchema}".session_sandbox_bindings WHERE session_id = $1`,
                    [mem.sessionId],
                );
                if (b?.membership_state === "detached") {
                    detached = true;
                    break;
                }
                await new Promise((r) => setTimeout(r, 150));
            }
            expect(detached).toBe(true);
            expect(fs.existsSync(sandboxCheckoutDir)).toBe(true);

            const boxAfterDetach = await stack.call("getToolsSandbox", { sandboxId: box.sandboxId });
            await stack.call("deleteToolsSandbox", {
                sandboxId: box.sandboxId,
                version: boxAfterDetach.version,
            });

            const sharedDeadline = Date.now() + 25_000;
            let sharedState = null;
            while (Date.now() < sharedDeadline) {
                const { rows: [r] } = await stack.sqlPool.query(
                    `SELECT compute_state FROM "${env.cmsSchema}".tools_sandboxes WHERE sandbox_id = $1`,
                    [box.sandboxId],
                );
                sharedState = r?.compute_state ?? null;
                if (sharedState === "deleted") break;
                await new Promise((r) => setTimeout(r, 150));
            }
            expect(sharedState).toBe("deleted");
            const { rows: cleanupRows } = await stack.sqlPool.query(
                `SELECT scope, status FROM "${env.cmsSchema}".tools_sandbox_cleanup WHERE sandbox_id = $1`,
                [box.sandboxId],
            );
            expect(cleanupRows.some((r) => r.scope === "resource" && r.status === "completed")).toBe(true);
            expect(cleanupRows.some((r) => r.scope === "workspace" && r.status === "completed")).toBe(true);
            expect(fs.existsSync(sandboxCheckoutDir)).toBe(false);
        } finally {
            await stack.stop();
        }
    });

    it("L8: Two owners — Owner B cannot list, read, attach, delete, or restart Owner A's Shared sandbox (zero existence oracle)", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const stack = await startScenarioStack(env, {
            principal: ALICE_PRINCIPAL,
            respond: () => ({ content: "OK" }),
        });

        try {
            const aliceBox = await stack.call("createToolsSandbox", {
                name: "alice-private-box",
                profileId: "proc-runtime24",
                idempotencyKey: "scen-l8-alice",
                workspace: { root: "git", folder: "app" },
            });
            expect(aliceBox.sandboxId).toBeTruthy();

            // 1. Bob's list does not include Alice's sandbox.
            const bobList = await stack.call("listToolsSandboxes", {}, stack.bobAuth);
            expect(bobList.sandboxes ?? []).toEqual([]);

            // 2. Bob's getToolsSandbox returns NOT_FOUND (never FORBIDDEN / existence oracle).
            await expect(
                stack.call("getToolsSandbox", { sandboxId: aliceBox.sandboxId }, stack.bobAuth),
            ).rejects.toMatchObject({ code: "NOT_FOUND" });

            // 3. Bob's HTTP GET returns 404 NOT_FOUND.
            const httpGet = await fetch(`${stack.apiBaseUrl}/management/tools-sandboxes/${aliceBox.sandboxId}`, {
                headers: { "x-test-principal": "bob" },
            });
            expect(httpGet.status).toBe(404);
            const httpBody = await httpGet.json();
            expect(httpBody?.error?.code).toBe("NOT_FOUND");

            // 4. Bob cannot attach a new session to Alice's sandbox.
            await expect(
                stack.call("createSession", {
                    model: FIXTURE_QUALIFIED_MODEL,
                    toolsSandbox: { kind: "shared", sandboxId: aliceBox.sandboxId },
                }, stack.bobAuth),
            ).rejects.toMatchObject({ code: "NOT_FOUND" });

            // 5. Bob cannot delete Alice's sandbox.
            await expect(
                stack.call("deleteToolsSandbox", {
                    sandboxId: aliceBox.sandboxId,
                    version: aliceBox.version,
                }, stack.bobAuth),
            ).rejects.toMatchObject({ code: "NOT_FOUND" });

            const aliceSess = await stack.call("createSession", {
                model: FIXTURE_QUALIFIED_MODEL,
                toolsSandbox: { kind: "shared", sandboxId: aliceBox.sandboxId },
            });
            const aliceBeforeBob = await stack.call("getToolsSandbox", { sandboxId: aliceBox.sandboxId });

            // 6. Bob cannot restart it through Alice's session.
            await expect(
                stack.call("restartToolsSandbox", { sessionId: aliceSess.sessionId }, stack.bobAuth),
            ).rejects.toMatchObject({ code: "NOT_FOUND" });

            // Alice's sandbox is completely untouched by Bob's attempts.
            const aliceCheck = await stack.call("getToolsSandbox", { sandboxId: aliceBox.sandboxId });
            expect(aliceCheck.sandboxId).toBe(aliceBox.sandboxId);
            expect(aliceCheck.version).toBe(aliceBeforeBob.version);
        } finally {
            await stack.stop();
        }
    });

    it("L9: Model change between turns on one allocation — catalog changes, lease epoch advances, next call works, and continues working after worker restart", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const modelA = `${FIXTURE_PROVIDER}:claude-sonnet-4.5`;
        const modelB = `${FIXTURE_PROVIDER}:gpt-5.3-codex`;

        const stack = await startScenarioStack(env, {
            extraModels: ["claude-sonnet-4.5", "gpt-5.3-codex"],
            extraPrograms: ["view", "edit", "apply_patch"],
            useCustomExecutorCapabilities: true,
            respond: (_body, position) => {
                const latest = String(position.lastUserText ?? "");
                if (latest.includes("Continue on ")) {
                    return { content: "L9_MODEL_SWITCH_ACK" };
                }
                if (latest.includes("L9_TURN_1")) {
                    if (position.step === 0) {
                        return {
                            tools: [{
                                name: "bash",
                                args: { command: "echo L9_T1:$SANDBOX_ALLOC_ID > l9.txt && cat l9.txt", description: "turn 1 on model A" },
                            }],
                        };
                    }
                    return { content: `L9_T1_OK:${position.toolResults.join("|")}` };
                }
                if (latest.includes("L9_TURN_2")) {
                    if (position.step === 0) {
                        return {
                            tools: [{
                                name: "bash",
                                args: { command: "echo L9_T2:$SANDBOX_ALLOC_ID >> l9.txt && cat l9.txt", description: "turn 2 on model B" },
                            }],
                        };
                    }
                    return { content: `L9_T2_OK:${position.toolResults.join("|")}` };
                }
                if (latest.includes("L9_TURN_3")) {
                    if (position.step === 0) {
                        return {
                            tools: [{
                                name: "bash",
                                args: { command: "echo L9_T3:$SANDBOX_ALLOC_ID >> l9.txt && cat l9.txt", description: "turn 3 after worker restart" },
                            }],
                        };
                    }
                    return { content: `L9_T3_OK:${position.toolResults.join("|")}` };
                }
                return { content: "OK" };
            },
        });

        try {
            fs.mkdirSync(path.join(stack.sharedRoot, "l9-plain"), { recursive: true });
            const created = await stack.call("createSession", {
                model: modelA,
                workspace: { root: "shared", folder: "l9-plain" },
                toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
            });
            const sid = created.sessionId;

            // Turn 1 on Model A (claude-sonnet-4.5)
            await stack.call("sendMessage", { sessionId: sid, prompt: "L9_TURN_1" });
            const t1 = await stack.waitForTurn(sid, 0, 45_000);
            expect(t1.failed, `L9 T1 failed: ${t1.error}`).not.toBe(true);
            const afterT1 = await queryBindingAndSandbox(stack.sqlPool, env.cmsSchema, sid);
            const alloc1 = afterT1.sandbox.allocation_id;
            const epoch1 = Number(afterT1.binding.agent_lease_epoch);
            const acq1 = stack.provider.observedAcquires.filter((a) => a.sessionId === sid && a.role === "agent");
            expect(acq1.length).toBeGreaterThanOrEqual(1);
            const digest1 = acq1[acq1.length - 1].catalogDigest;
            expect(t1.content).toContain(`L9_T1:${alloc1}`);

            // Switch model to Model B (gpt-5.3-codex) between turns on the SAME allocation!
            await stack.call("setSessionModel", { sessionId: sid, options: { model: modelB } });
            const tSwitch = await stack.waitForTurn(sid, t1.maxSeq, 30_000);
            expect(tSwitch.failed, `L9 model switch turn failed: ${tSwitch.error}`).not.toBe(true);

            // Turn 2 on Model B -> catalog changes, lease epoch advances, next call works on SAME allocation!
            await stack.call("sendMessage", { sessionId: sid, prompt: "L9_TURN_2" });
            const t2 = await stack.waitForTurn(sid, tSwitch.maxSeq, 45_000);
            expect(t2.failed, `L9 T2 after model switch failed: ${t2.error}`).not.toBe(true);
            expect(t2.content, `L9 T2 tool error: ${t2.content}`).not.toContain("CATALOG_MISMATCH");
            expect(t2.content).toContain(`L9_T2:${alloc1}`);

            const afterT2 = await queryBindingAndSandbox(stack.sqlPool, env.cmsSchema, sid);
            expect(afterT2.sandbox.allocation_id).toBe(alloc1);
            const epoch2 = Number(afterT2.binding.agent_lease_epoch);
            const acq2 = stack.provider.observedAcquires.filter((a) => a.sessionId === sid && a.role === "agent");
            const digest2 = acq2[acq2.length - 1].catalogDigest;
            expect(digest2, "model change between claude-sonnet-4.5 and gpt-5.3-codex should change real catalog digest").not.toBe(digest1);
            expect(epoch2, `lease epoch must advance on catalog change (${epoch1} -> ${epoch2})`).toBeGreaterThan(epoch1);

            // Restart worker and run Turn 3 on Model B on the SAME allocation!
            await stack.restartWorker();
            await stack.call("sendMessage", { sessionId: sid, prompt: "L9_TURN_3" });
            const t3 = await stack.waitForTurn(sid, t2.maxSeq, 75_000);
            expect(t3.timedOut, "L9 T3 after worker restart timed out").not.toBe(true);
            expect(t3.failed, `L9 T3 after worker restart failed: ${t3.error}`).not.toBe(true);
            expect(t3.content, `L9 T3 tool error: ${t3.content}`).not.toContain("CATALOG_MISMATCH");
            expect(t3.content).toContain(`L9_T3:${alloc1}`);

            const afterT3 = await queryBindingAndSandbox(stack.sqlPool, env.cmsSchema, sid);
            expect(afterT3.sandbox.allocation_id).toBe(alloc1);
            expect(Number(afterT3.binding.agent_lease_epoch)).toBeGreaterThan(epoch2);
        } finally {
            await stack.stop();
        }
    });

    it("L5-checkout: Worker restart while checkout write is OPEN (pending) at drain cut — it goes on, runs once, and its lock ends with it", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        let longCallStartedResolve;
        const longCallStarted = new Promise((res) => { longCallStartedResolve = res; });
        // Track EVERY callId whose arguments contain L5_CHK_MARKER (never overwrite).
        const markerCallIds = [];

        const stack = await startScenarioStack(env, {
            oneWriterPerClone: true,
            // An aborted signal of invoke only ends the wait of Worker 1. The command goes on and keeps its checkout locked.
            abortInvokeOnSignal: true,
            onToolExec: (ev) => {
                if (ev.name === "bash" && String(ev.arguments?.command ?? "").includes("L5_CHK_MARKER")) {
                    if (!markerCallIds.includes(ev.callId)) markerCallIds.push(ev.callId);
                    longCallStartedResolve();
                }
            },
            respond: (_body, position) => {
                const latest = String(position.lastUserText ?? "");
                if (latest.includes("Work in this session was interrupted.")) {
                    return { content: `L5_WENT_ON:${latest}` };
                }
                if (latest.includes("L5_CHK_WRITE")) {
                    if (position.step === 0) {
                        return {
                            tools: [{
                                name: "bash",
                                args: {
                                    // Long enough (12 s > 5 s shutdown drain) to be cut by Worker 1's drain.
                                    command: "sleep 12 && echo L5_CHK_MARKER >> l5-chk-runs.txt && cat l5-chk-runs.txt",
                                    description: "long checkout write across worker restart",
                                },
                            }],
                        };
                    }
                    return { content: `L5_CHK_RECOVERED:${position.toolResults.join("|")}` };
                }
                return { content: "OK" };
            },
        });

        try {
            const box = await stack.call("createToolsSandbox", {
                name: "l5-chk-box",
                profileId: "proc-runtime24",
                idempotencyKey: "scen-l5-chk",
                workspace: { root: "git", folder: "app" },
            });
            const sandboxCheckoutDir = path.join(stack.gitRoot, "sandboxes", box.sandboxId, "app");
            const sid = (await stack.call("createSession", {
                model: FIXTURE_QUALIFIED_MODEL,
                toolsSandbox: { kind: "shared", sandboxId: box.sandboxId },
            })).sessionId;

            await stack.call("sendMessage", { sessionId: sid, prompt: "L5_CHK_WRITE" });
            await Promise.race([
                longCallStarted,
                new Promise((_, rej) => setTimeout(() => rej(new Error("L5-checkout call did not start")), 25_000)),
            ]);

            // Verify a REAL checkout_writer_leases row is held while the write runs!
            const { rows: midLeases } = await stack.sqlPool.query(
                `SELECT checkout_ref, lease_state, role FROM "${env.cmsSchema}".checkout_writer_leases WHERE session_id = $1`,
                [sid],
            );
            expect(midLeases.length, "L5-checkout must hold a real checkout_writer_leases row while running").toBe(1);
            expect(midLeases[0].role).toBe("agent");

            // Restart worker while the checkout write is STILL running!
            await stack.restartWorker();

            const { rows: preReconcileRows } = await stack.sqlPool.query(
                `SELECT call_id, status, job_tree_state, exit_code, outcome, cancel_requested_at FROM "${env.cmsSchema}".managed_tool_calls
                  WHERE session_id = $1`,
                [sid],
            );

            const turn = await stack.waitForTurn(sid, 0, 75_000);
            expect(turn.timedOut).not.toBe(true);
            expect(turn.failed, `L5-checkout unexpectedly failed: ${turn.error}`).not.toBe(true);

            expect(markerCallIds.length, `expected 1 callId for L5_CHK_MARKER, got ${JSON.stringify(markerCallIds)}`).toBe(1);
            const totalMarkerInvokes = markerCallIds.reduce(
                (sum, cid) => sum + (stack.provider.invokeCountByCallId.get(cid) ?? 0),
                0,
            );
            expect(totalMarkerInvokes, `L5-checkout invoked more than once across callIds=${JSON.stringify(markerCallIds)}`).toBe(1);
            const longCallId = markerCallIds[0];

            const { rows: journalRows } = await stack.sqlPool.query(
                `SELECT call_id, status, job_tree_state, exit_code FROM "${env.cmsSchema}".managed_tool_calls
                  WHERE session_id = $1`,
                [sid],
            );
            expect(journalRows.length).toBe(1);
            const longRow = journalRows[0];
            const preReconcileLongRow = preReconcileRows.find((r) => r.call_id === longCallId) ?? null;
            const cancelCount = stack.provider.cancelCountByCallId.get(longCallId) ?? 0;
            const runsFile = path.join(sandboxCheckoutDir, "l5-chk-runs.txt");

            expect(preReconcileLongRow).toMatchObject({ status: "pending", cancel_requested_at: null });
            expect(cancelCount).toBe(0);
            expect(longRow).toMatchObject({ status: "completed", job_tree_state: "exited", exit_code: 0 });
            expect(turn.content).toContain("L5_WENT_ON:");
            expect(turn.content).toContain("- bash, completed, exit code 0\n");
            expect(fs.readFileSync(runsFile, "utf8")).toBe("L5_CHK_MARKER\n");

            const { rows: endLeases } = await stack.sqlPool.query(
                `SELECT * FROM "${env.cmsSchema}".checkout_writer_leases WHERE session_id = $1`,
                [sid],
            );
            expect(endLeases, "L5-checkout must release checkout lease after reconcile").toEqual([]);
        } finally {
            await stack.stop();
        }
    });

    it("L9-checkout: Model change between turns + worker restart ON A REAL CHECKOUT — catalog changes, epoch advances, checkout leases reserve/release cleanly across all 3 turns", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const modelA = `${FIXTURE_PROVIDER}:claude-sonnet-4.5`;
        const modelB = `${FIXTURE_PROVIDER}:gpt-5.3-codex`;

        const stack = await startScenarioStack(env, {
            extraModels: ["claude-sonnet-4.5", "gpt-5.3-codex"],
            extraPrograms: ["view", "edit", "apply_patch"],
            useCustomExecutorCapabilities: true,
            respond: (_body, position) => {
                const latest = String(position.lastUserText ?? "");
                if (latest.includes("Continue on ")) {
                    return { content: "L9_CHK_SWITCH_ACK" };
                }
                if (latest.includes("L9_CHK_T1")) {
                    if (position.step === 0) {
                        return { tools: [{ name: "bash", args: { command: "echo L9_CHK_1:$SANDBOX_ALLOC_ID > l9c.txt && cat l9c.txt", description: "t1" } }] };
                    }
                    return { content: `L9C1:${position.toolResults.join("|")}` };
                }
                if (latest.includes("L9_CHK_T2")) {
                    if (position.step === 0) {
                        return { tools: [{ name: "bash", args: { command: "echo L9_CHK_2:$SANDBOX_ALLOC_ID >> l9c.txt && cat l9c.txt", description: "t2" } }] };
                    }
                    return { content: `L9C2:${position.toolResults.join("|")}` };
                }
                if (latest.includes("L9_CHK_T3")) {
                    if (position.step === 0) {
                        return { tools: [{ name: "bash", args: { command: "echo L9_CHK_3:$SANDBOX_ALLOC_ID >> l9c.txt && cat l9c.txt", description: "t3" } }] };
                    }
                    return { content: `L9C3:${position.toolResults.join("|")}` };
                }
                return { content: "OK" };
            },
        });

        try {
            const box = await stack.call("createToolsSandbox", {
                name: "l9-chk-box",
                profileId: "proc-runtime24",
                idempotencyKey: "scen-l9-chk",
                workspace: { root: "git", folder: "app" },
            });
            const sandboxCheckoutDir = path.join(stack.gitRoot, "sandboxes", box.sandboxId, "app");
            const sid = (await stack.call("createSession", {
                model: modelA,
                toolsSandbox: { kind: "shared", sandboxId: box.sandboxId },
            })).sessionId;

            await stack.call("sendMessage", { sessionId: sid, prompt: "L9_CHK_T1" });
            const t1 = await stack.waitForTurn(sid, 0, 45_000);
            expect(t1.failed).not.toBe(true);
            const after1 = await queryBindingAndSandbox(stack.sqlPool, env.cmsSchema, sid);
            const alloc1 = after1.sandbox.allocation_id;
            const ep1 = Number(after1.binding.agent_lease_epoch);
            expect(t1.content).toContain(`L9_CHK_1:${alloc1}`);

            await stack.call("setSessionModel", { sessionId: sid, options: { model: modelB } });
            const tSw = await stack.waitForTurn(sid, t1.maxSeq, 30_000);
            expect(tSw.failed).not.toBe(true);

            await stack.call("sendMessage", { sessionId: sid, prompt: "L9_CHK_T2" });
            const t2 = await stack.waitForTurn(sid, tSw.maxSeq, 45_000);
            expect(t2.failed).not.toBe(true);
            expect(t2.content).toContain(`L9_CHK_2:${alloc1}`);
            const after2 = await queryBindingAndSandbox(stack.sqlPool, env.cmsSchema, sid);
            expect(after2.sandbox.allocation_id).toBe(alloc1);
            expect(Number(after2.binding.agent_lease_epoch)).toBeGreaterThan(ep1);

            await stack.restartWorker();
            await stack.call("sendMessage", { sessionId: sid, prompt: "L9_CHK_T3" });
            const t3 = await stack.waitForTurn(sid, t2.maxSeq, 75_000);
            expect(t3.timedOut, "L9-checkout T3 after worker restart timed out").not.toBe(true);
            expect(t3.failed).not.toBe(true);
            expect(t3.content).toContain(`L9_CHK_3:${alloc1}`);
            const after3 = await queryBindingAndSandbox(stack.sqlPool, env.cmsSchema, sid);
            expect(after3.sandbox.allocation_id).toBe(alloc1);
            expect(Number(after3.binding.agent_lease_epoch)).toBeGreaterThan(Number(after2.binding.agent_lease_epoch));

            expect(fs.readFileSync(path.join(sandboxCheckoutDir, "l9c.txt"), "utf8")).toContain(`L9_CHK_3:${alloc1}`);
            const { rows: endLeases } = await stack.sqlPool.query(
                `SELECT * FROM "${env.cmsSchema}".checkout_writer_leases WHERE session_id = $1`,
                [sid],
            );
            expect(endLeases).toEqual([]);
        } finally {
            await stack.stop();
        }
    });
});
