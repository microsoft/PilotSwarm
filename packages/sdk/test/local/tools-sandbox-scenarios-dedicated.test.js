/**
 * ToolsSandbox End-to-End Scenarios — Dedicated Mode (D1..D4 + D3-plain control).
 *
 * Real startup paths only (real worker, session-manager, PortalRuntime + HTTP router,
 * example repo-service, SupervisedProcessToolsSandboxProvider, PG16, scripted model).
 *
 * Run all:
 *   npm exec --workspace=packages/sdk -- vitest run test/local/tools-sandbox-scenarios-dedicated.test.js
 * Run one step:
 *   npm exec --workspace=packages/sdk -- vitest run test/local/tools-sandbox-scenarios-dedicated.test.js -t "D1:"
 */
import "../helpers/tools-sandbox-on.js";
import { describe, expect, it, vi } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { useSuiteEnv } from "../helpers/local-env.js";
import {
    FIXTURE_QUALIFIED_MODEL,
    startScenarioStack,
    untilPort,
} from "../helpers/tools-sandbox-scenario-harness.mjs";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 120_000;

describe("ToolsSandbox Scenarios — Dedicated Mode", () => {
    it("D1: Dedicated session with NO workspace writes in its working folder and control side reads it in the person's home (email owner E4/E5)", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const stack = await startScenarioStack(env, {
            respond: (body, position) => {
                const userMsgs = (body.messages ?? []).filter((m) => m.role === "user");
                const latest = String(userMsgs[userMsgs.length - 1]?.content ?? "");
                if (latest.includes("D1_WRITE_HOME")) {
                    if (position.step === 0) {
                        return {
                            tools: [{
                                name: "bash",
                                args: { command: "printf 'd1-from-sandbox\\n' > d1-home.txt && pwd && cat d1-home.txt", description: "write home" },
                            }],
                        };
                    }
                    return { content: `D1_RESULT:${position.toolResults.join("|")}` };
                }
                return { content: "OK" };
            },
        });
        try {
            // Create Dedicated session with NO explicit workspace (owner has email alice@dev.local -> users/alice_dev.local).
            const created = await stack.call("createSession", {
                model: FIXTURE_QUALIFIED_MODEL,
                toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
            });
            const sid = created.sessionId;
            await stack.call("sendMessage", { sessionId: sid, prompt: "D1_WRITE_HOME" });
            const turn = await stack.waitForTurn(sid, 0, 30_000);

            // Both sides must succeed: inside sandbox AND control side reads it in Alice's email home folder.
            expect(turn.failed).not.toBe(true);
            expect(turn.timedOut).not.toBe(true);
            expect(turn.content).toContain("d1-from-sandbox");
            expect(turn.content).not.toContain("Working directory does not exist on mounted workspace");

            const controlFile = path.join(stack.aliceSandboxDir, "d1-home.txt");
            expect(fs.existsSync(controlFile)).toBe(true);
            expect(fs.readFileSync(controlFile, "utf8")).toBe("d1-from-sandbox\n");
        } finally {
            await stack.stop();
        }
    });

    it("D1-email-subject (blind spot e): Dedicated session owned by a proxy principal whose subject is an email ('alice@dev.local') runs shell cleanly", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const emailSubjectPrincipal = {
            provider: "proxy",
            subject: "alice@dev.local",
            email: "alice@dev.local",
            displayName: "Alice Proxy",
        };
        const stack = await startScenarioStack(env, {
            principal: emailSubjectPrincipal,
            respond: (body, position) => {
                const userMsgs = (body.messages ?? []).filter((m) => m.role === "user");
                const latest = String(userMsgs[userMsgs.length - 1]?.content ?? "");
                if (latest.includes("EMAIL_SUBJ_RUN")) {
                    if (position.step === 0) {
                        return { tools: [{ name: "bash", args: { command: "echo EMAIL_SUBJ_OK", description: "run under email subject" } }] };
                    }
                    return { content: `RES:${position.toolResults.join("|")}` };
                }
                return { content: "OK" };
            },
        });
        try {
            const created = await stack.call("createSession", {
                model: FIXTURE_QUALIFIED_MODEL,
                workspace: { root: "shared" },
                toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
            });
            await stack.call("sendMessage", { sessionId: created.sessionId, prompt: "EMAIL_SUBJ_RUN" });
            const turn = await stack.waitForTurn(created.sessionId, 0, 30_000);
            expect(turn.failed, `D1-email-subject failed: ${turn.error}`).not.toBe(true);
            expect(turn.content).toContain("EMAIL_SUBJ_OK");
        } finally {
            await stack.stop();
        }
    });

    it("D2: session checkout + set_session_workspace -> next turn edits and tests in checkout; control side sees edit; unrelated Worker lease still refuses Dedicated pin (E7)", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        let targetWorkspace = null;
        const stack = await startScenarioStack(env, {
            respond: (body, position) => {
                const userMsgs = (body.messages ?? []).filter((m) => m.role === "user");
                const latest = String(userMsgs[userMsgs.length - 1]?.content ?? "");
                if (latest.includes("D2_SWITCH_WS")) {
                    if (position.step === 0) {
                        return {
                            tools: [{
                                name: "set_session_workspace",
                                args: targetWorkspace,
                            }],
                        };
                    }
                    return { content: `D2_SWITCHED:${position.toolResults.join("|")}` };
                }
                if (latest.includes("D2_EDIT_AND_TEST")) {
                    if (position.step === 0) {
                        return {
                            tools: [{
                                name: "bash",
                                args: { command: "printf 'd2-checkout-edit\\n' > d2.txt && test -f d2.txt && echo D2_TEST_PASS", description: "edit and test" },
                            }],
                        };
                    }
                    return { content: `D2_EDITED:${position.toolResults.join("|")}` };
                }
                return { content: "INIT_OK" };
            },
        });
        try {
            const created = await stack.call("createSession", {
                model: FIXTURE_QUALIFIED_MODEL,
                workspace: { root: "shared" },
                toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
            });
            const sid = created.sessionId;
            // First turn so set_session_workspace is allowed.
            await stack.call("sendMessage", { sessionId: sid, prompt: "WARMUP" });
            const t0 = await stack.waitForTurn(sid, 0, 30_000);
            expect(t0.failed).not.toBe(true);

            // Make real session-tree clone via example repo service.
            const clone = await stack.createRepoClone(sid, "app");
            targetWorkspace = clone.workspace; // { root: "git", folder: "sessions/<sid>/app" }

            // Switch to the checkout via set_session_workspace (applies next turn).
            await stack.call("sendMessage", { sessionId: sid, prompt: "D2_SWITCH_WS" });
            const t1 = await stack.waitForTurn(sid, t0.maxSeq, 30_000);
            expect(t1.failed, `D2 switch turn failed: ${t1.error}`).not.toBe(true);

            // Next turn edits and runs a test in the checkout (exposes E7 if own Worker lease blocks Dedicated pin!).
            await stack.call("sendMessage", { sessionId: sid, prompt: "D2_EDIT_AND_TEST" });
            const t2 = await stack.waitForTurn(sid, t1.maxSeq, 30_000);
            expect(t2.failed, `D2 edit turn failed: ${t2.error}`).not.toBe(true);
            expect(t2.timedOut).not.toBe(true);
            expect(t2.content).toContain("D2_TEST_PASS");

            // Control side sees the edit inside the session clone on disk.
            const editedPath = path.join(clone.path, "d2.txt");
            expect(fs.existsSync(editedPath)).toBe(true);
            expect(fs.readFileSync(editedPath, "utf8")).toBe("d2-checkout-edit\n");

            // Negative check: an unrelated active Worker lease on a checkout MUST still refuse Dedicated pin!
            const otherSid = (await stack.call("createSession", {
                model: FIXTURE_QUALIFIED_MODEL,
                toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
            })).sessionId;
            const otherClone = await stack.createRepoClone(otherSid, "app");
            const workerLeaseResp = await fetch(new URL("/v1/leases", stack.serviceUrl), {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    checkout: otherClone.workspace.folder,
                    sessionId: "unrelated-worker-session",
                    rootSessionId: otherSid,
                    workerNodeId: "other-worker",
                    turnIndex: 1,
                }),
            });
            expect(workerLeaseResp.ok).toBe(true);
            const pinResp = await fetch(new URL("/v1/clones/describe-sandbox", stack.serviceUrl), {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    authorization: "Bearer tsbx-scenario-host-token",
                },
                body: JSON.stringify({
                    checkout: otherClone.workspace.folder,
                    rootSessionId: otherSid,
                    sandboxId: "sb-neg-check",
                    owner: stack.auth.principal,
                }),
            });
            expect(pinResp.ok).toBe(false);
            const pinErr = await pinResp.json();
            expect(String(pinErr.error?.message || pinErr.message || "")).toMatch(/uncontrolled Worker lease/i);
        } finally {
            await stack.stop();
        }
    });

    it("D3: Dedicated session on a CHECKOUT starts a background HTTP server, runs further shell calls, reads output, reaches server, and stops it with stop_bash", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        let serverPort = null;
        let serverShellId = "d3-http-srv";
        let targetWorkspace = null;
        const collectedWork = [];
        const collectedStop = [];
        const stack = await startScenarioStack(env, {
            respond: (body, position) => {
                const userMsgs = (body.messages ?? []).filter((m) => m.role === "user");
                const latest = String(userMsgs[userMsgs.length - 1]?.content ?? "");
                if (latest.includes("D3_SWITCH_WS")) {
                    if (position.step === 0) return { tools: [{ name: "set_session_workspace", args: targetWorkspace }] };
                    return { content: `SWITCHED:${position.toolResults.join("|")}` };
                }
                if (latest.includes("D3_START_SERVER")) {
                    if (position.step === 0) {
                        return {
                            tools: [{
                                name: "bash",
                                args: {
                                    mode: "async",
                                    shellId: serverShellId,
                                    command: "node -e \"const http=require('http');const s=http.createServer((q,r)=>{r.end('D3_HTTP_ALIVE');});s.listen(0,'127.0.0.1',()=>{console.log('PORT='+s.address().port);});\"",
                                    description: "start http server",
                                },
                            }],
                        };
                    }
                    return untilPort(serverShellId, position, "STARTED");
                }
                if (latest.includes("D3_SAME_SESSION_WORK")) {
                    if (position.step > 0) collectedWork.push(...position.toolResults);
                    if (position.step === 0) {
                        return {
                            tools: [{
                                name: "bash",
                                args: { command: `printf 'during-bg\\n' > bg-note.txt && node -e "fetch('http://127.0.0.1:${serverPort}').then(r=>r.text()).then(t=>console.log('GOT='+t))"`, description: "write and curl server" },
                            }],
                        };
                    }
                    if (position.step === 1) {
                        return {
                            tools: [{
                                name: "read_bash",
                                args: { shellId: serverShellId, delay: 1 },
                            }],
                        };
                    }
                    return { content: `WORKED:${collectedWork.join("|")}` };
                }
                if (latest.includes("D3_STOP_SERVER")) {
                    if (position.step > 0) collectedStop.push(...position.toolResults);
                    if (position.step === 0) {
                        return {
                            tools: [{
                                name: "stop_bash",
                                args: { shellId: serverShellId },
                            }],
                        };
                    }
                    if (position.step === 1) {
                        return {
                            tools: [{
                                name: "bash",
                                args: { command: "echo AFTER_STOP_OK", description: "verify after stop" },
                            }],
                        };
                    }
                    return { content: `STOPPED:${collectedStop.join("|")}` };
                }
                return { content: "OK" };
            },
        });
        try {
            // Create Dedicated session, create session-tree clone, and switch to checkout via set_session_workspace.
            const created = await stack.call("createSession", {
                model: FIXTURE_QUALIFIED_MODEL,
                workspace: { root: "shared" },
                toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
            });
            const sid = created.sessionId;
            await stack.call("sendMessage", { sessionId: sid, prompt: "WARMUP" });
            const t0 = await stack.waitForTurn(sid, 0, 30_000);
            expect(t0.failed).not.toBe(true);
            const clone = await stack.createRepoClone(sid, "app");
            targetWorkspace = clone.workspace;
            await stack.call("sendMessage", { sessionId: sid, prompt: "D3_SWITCH_WS" });
            const tSw = await stack.waitForTurn(sid, t0.maxSeq, 30_000);
            expect(tSw.failed, `D3 workspace switch failed: ${tSw.error}`).not.toBe(true);

            // Step 1: Start background HTTP server on the checkout.
            await stack.call("sendMessage", { sessionId: sid, prompt: "D3_START_SERVER" });
            const t1 = await stack.waitForTurn(sid, tSw.maxSeq, 60_000);
            expect(t1.failed, `D3 start turn failed: ${t1.error}`).not.toBe(true);
            expect(t1.timedOut, `D3 start turn timed out (status=${t1.status}, error=${t1.error})`).not.toBe(true);
            const m = String(t1.content ?? "").match(/PORT=(\d+)/);
            expect(m).not.toBeNull();
            serverPort = Number(m[1]);

            // Control side confirms server is actually listening.
            const ctrlResp = await fetch(`http://127.0.0.1:${serverPort}`);
            expect(await ctrlResp.text()).toBe("D3_HTTP_ALIVE");

            // Step 2 & 3: Same session runs further shell calls, reaches server, and reads output via read_bash.
            await stack.call("sendMessage", { sessionId: sid, prompt: "D3_SAME_SESSION_WORK" });
            const t2 = await stack.waitForTurn(sid, t1.maxSeq, 30_000);
            expect(t2.failed).not.toBe(true);
            expect(t2.content).not.toContain("reserved by another writer");
            expect(t2.content).toContain("GOT=D3_HTTP_ALIVE");
            expect(t2.content).toContain(`PORT=${serverPort}`);
            expect(fs.readFileSync(path.join(clone.path, "bg-note.txt"), "utf8")).toBe("during-bg\n");

            // Step 4: Same session stops server with stop_bash, then runs a follow-up shell call.
            await stack.call("sendMessage", { sessionId: sid, prompt: "D3_STOP_SERVER" });
            const t3 = await stack.waitForTurn(sid, t2.maxSeq, 30_000);
            expect(t3.failed).not.toBe(true);
            expect(t3.content).not.toContain("reserved by another writer");
            expect(t3.content).toContain("AFTER_STOP_OK");

            // Control side confirms server is stopped and checkout lease is released.
            await expect(fetch(`http://127.0.0.1:${serverPort}`)).rejects.toThrow();
            const { rows: leases } = await stack.sqlPool.query(
                `SELECT * FROM "${env.cmsSchema}".checkout_writer_leases WHERE session_id = $1`,
                [sid],
            );
            expect(leases).toEqual([]);
        } finally {
            await stack.stop();
        }
    });

    it("D3-plain (control): Dedicated session on a PLAIN folder (no checkout lease) runs the full 6-step background server sequence", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        let serverPort = null;
        const serverShellId = "d3-plain-srv";
        const plainCollected = [];
        const stack = await startScenarioStack(env, {
            respond: (body, position) => {
                const userMsgs = (body.messages ?? []).filter((m) => m.role === "user");
                const latest = String(userMsgs[userMsgs.length - 1]?.content ?? "");
                if (latest.includes("PLAIN_START")) {
                    if (position.step === 0) {
                        return {
                            tools: [{
                                name: "bash",
                                args: {
                                    mode: "async",
                                    shellId: serverShellId,
                                    command: "node -e \"const http=require('http');const s=http.createServer((q,r)=>{r.end('PLAIN_ALIVE');});s.listen(0,'127.0.0.1',()=>{console.log('PORT='+s.address().port);});\"",
                                    description: "start plain http server",
                                },
                            }],
                        };
                    }
                    return untilPort(serverShellId, position, "STARTED");
                }
                if (latest.includes("PLAIN_USE_AND_STOP")) {
                    if (position.step > 0) plainCollected.push(...position.toolResults);
                    if (position.step === 0) {
                        return {
                            tools: [{
                                name: "bash",
                                args: { command: `node -e "fetch('http://127.0.0.1:${serverPort}').then(r=>r.text()).then(t=>console.log('GOT='+t))"`, description: "reach server" },
                            }],
                        };
                    }
                    if (position.step === 1) {
                        return { tools: [{ name: "read_bash", args: { shellId: serverShellId, delay: 1 } }] };
                    }
                    if (position.step === 2) {
                        return { tools: [{ name: "stop_bash", args: { shellId: serverShellId } }] };
                    }
                    if (position.step === 3) {
                        return { tools: [{ name: "bash", args: { command: "echo PLAIN_AFTER_STOP", description: "after stop" } }] };
                    }
                    return { content: `DONE:${plainCollected.join("|")}` };
                }
                return { content: "OK" };
            },
        });
        try {
            const created = await stack.call("createSession", {
                model: FIXTURE_QUALIFIED_MODEL,
                workspace: { root: "shared" },
                toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
            });
            const sid = created.sessionId;
            await stack.call("sendMessage", { sessionId: sid, prompt: "PLAIN_START" });
            const t1 = await stack.waitForTurn(sid, 0, 60_000);
            expect(t1.failed).not.toBe(true);
            const m = t1.content.match(/PORT=(\d+)/);
            expect(m).not.toBeNull();
            serverPort = Number(m[1]);

            await stack.call("sendMessage", { sessionId: sid, prompt: "PLAIN_USE_AND_STOP" });
            const t2 = await stack.waitForTurn(sid, t1.maxSeq, 30_000);
            expect(t2.failed).not.toBe(true);
            expect(t2.content).toContain("GOT=PLAIN_ALIVE");
            expect(t2.content).toContain("PLAIN_AFTER_STOP");
        } finally {
            await stack.stop();
        }
    });

    it("D4: portal Workspace pane lists/reads same checkout folder as shell; save during active write answers WORKSPACE_BUSY at once; after write ends save works and shell sees it", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        let startedServerShellId = "d4-writer-job";
        let targetWorkspace = null;
        const stack = await startScenarioStack(env, {
            oneWriterPerClone: true,
            respond: (body, position) => {
                const userMsgs = (body.messages ?? []).filter((m) => m.role === "user");
                const latest = String(userMsgs[userMsgs.length - 1]?.content ?? "");
                if (latest.includes("D4_SWITCH_WS")) {
                    if (position.step === 0) return { tools: [{ name: "set_session_workspace", args: targetWorkspace }] };
                    return { content: `SWITCHED:${position.toolResults.join("|")}` };
                }
                if (latest.includes("D4_WRITE_AND_HOLD")) {
                    if (position.step === 0) {
                        return {
                            tools: [{
                                name: "bash",
                                args: {
                                    mode: "async",
                                    shellId: startedServerShellId,
                                    command: "printf 'from-d4-shell\\n' > d4.txt && sleep 30",
                                    description: "write and keep running",
                                },
                            }],
                        };
                    }
                    return { content: `HELD:${position.toolResults.join("|")}` };
                }
                if (latest.includes("D4_STOP_JOB")) {
                    if (position.step === 0) {
                        return { tools: [{ name: "stop_bash", args: { shellId: startedServerShellId } }] };
                    }
                    return { content: `STOPPED:${position.toolResults.join("|")}` };
                }
                if (latest.includes("D4_READ_PORTAL_SAVE")) {
                    if (position.step === 0) {
                        return { tools: [{ name: "bash", args: { command: "cat d4.txt", description: "read portal save" } }] };
                    }
                    return { content: `SAW:${position.toolResults.join("|")}` };
                }
                return { content: "OK" };
            },
        });
        try {
            const created = await stack.call("createSession", {
                model: FIXTURE_QUALIFIED_MODEL,
                workspace: { root: "shared" },
                toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
            });
            const sid = created.sessionId;
            await stack.call("sendMessage", { sessionId: sid, prompt: "WARMUP" });
            const t0 = await stack.waitForTurn(sid, 0, 30_000);
            expect(t0.failed).not.toBe(true);
            const clone = await stack.createRepoClone(sid, "app");
            targetWorkspace = clone.workspace;
            await stack.call("sendMessage", { sessionId: sid, prompt: "D4_SWITCH_WS" });
            const tSw = await stack.waitForTurn(sid, t0.maxSeq, 30_000);
            expect(tSw.failed, `D4 workspace switch failed: ${tSw.error}`).not.toBe(true);

            await stack.call("sendMessage", { sessionId: sid, prompt: "D4_WRITE_AND_HOLD" });
            const t1 = await stack.waitForTurn(sid, tSw.maxSeq, 30_000);
            expect(t1.failed, `D4 write turn failed: ${t1.error}`).not.toBe(true);
            expect(t1.timedOut, `D4 write turn timed out (status=${t1.status}, error=${t1.error})`).not.toBe(true);

            // Portal Workspace pane lists and reads the same checkout folder as the shell!
            const listed = await stack.call("sessionWorkspaceFiles", {
                sessionId: sid,
                call: { op: "list", folder: "working", path: "" },
            });
            expect(listed.entries.map((e) => e.name)).toContain("d4.txt");
            const read = await stack.call("sessionWorkspaceFiles", {
                sessionId: sid,
                call: { op: "read", folder: "working", path: "d4.txt" },
            });
            expect(Buffer.from(read.contentBase64, "base64").toString("utf8")).toBe("from-d4-shell\n");

            // Portal save while the write job runs answers WORKSPACE_BUSY promptly:
            // Ruling 10 (m2): state-specific wording in message (no session/call IDs in text),
            // holder IDs in owner-scoped structured details.
            const reserve = vi.spyOn(stack.portal.transport.mgmt._catalog, "reserveCheckoutWriterLeases");
            const busyStart = Date.now();
            let saveErr = null;
            try {
                await stack.call("sessionWorkspaceFiles", {
                    sessionId: sid,
                    call: {
                        op: "write",
                        folder: "working",
                        path: "d4.txt",
                        contentBase64: Buffer.from("portal-while-busy\n").toString("base64"),
                        ifMatch: read.etag,
                        operationId: "d4-save-busy",
                    },
                });
            } catch (e) {
                saveErr = e;
            }
            expect(Date.now() - busyStart).toBeLessThan(10_000);
            expect(reserve, "the save asks for the lock once, and does not wait for it").toHaveBeenCalledTimes(1);
            expect(saveErr?.code).toBe("WORKSPACE_BUSY");
            expect(String(saveErr?.message ?? "")).toContain("reserved by a background job");
            expect(String(saveErr?.message ?? "")).not.toContain(sid);
            expect(saveErr?.details?.conflicts?.[0]?.sessionId).toBe(sid);
            expect(saveErr?.details?.conflicts?.[0]?.callId).toBeTruthy();
            expect(saveErr?.details?.conflicts?.[0]?.leaseState).toBe("job_running");

            // Stop the running job; now portal save works and the shell sees it!
            await stack.call("sendMessage", { sessionId: sid, prompt: "D4_STOP_JOB" });
            const t2 = await stack.waitForTurn(sid, t1.maxSeq, 30_000);
            expect(t2.failed).not.toBe(true);
            expect(t2.content).not.toContain("reserved by another writer");

            await stack.call("sessionWorkspaceFiles", {
                sessionId: sid,
                call: {
                    op: "write",
                    folder: "working",
                    path: "d4.txt",
                    contentBase64: Buffer.from("from-portal-save\n").toString("base64"),
                    ifMatch: read.etag,
                    operationId: "d4-save-ok",
                },
            });

            await stack.call("sendMessage", { sessionId: sid, prompt: "D4_READ_PORTAL_SAVE" });
            const t3 = await stack.waitForTurn(sid, t2.maxSeq, 30_000);
            expect(t3.failed).not.toBe(true);
            expect(t3.content).toContain("from-portal-save");
        } finally {
            await stack.stop();
        }
    });
});
