/**
 * ToolsSandbox End-to-End Scenarios — Shared Mode (01-model.md "build-box", S1..S7).
 *
 * Real startup paths only (real worker, session-manager, PortalRuntime + HTTP router,
 * example repo-service, SupervisedProcessToolsSandboxProvider, PG16, scripted model).
 *
 * Run all:
 *   npm exec --workspace=packages/sdk -- vitest run test/local/tools-sandbox-scenarios-shared.test.js
 * Run one step:
 *   npm exec --workspace=packages/sdk -- vitest run test/local/tools-sandbox-scenarios-shared.test.js -t "S4:"
 */
import "../helpers/tools-sandbox-on.js";
import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { useSuiteEnv } from "../helpers/local-env.js";
import {
    ALICE_PRINCIPAL,
    FIXTURE_QUALIFIED_MODEL,
    startScenarioStack,
    untilPort,
} from "../helpers/tools-sandbox-scenario-harness.mjs";
import { declareTestTools } from "../helpers/identity-registry.mjs";

// Every deployment tool has an identity row.
declareTestTools("read_http_probe");

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 300_000;

describe("ToolsSandbox Scenarios — Shared Mode (build-box walkthrough S1..S7)", () => {
    it("S1-S3: create named build-box with Git workspace -> A joins & edits -> B joins & sees A's edit", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const stack = await startScenarioStack(env, {
            respond: (body, position) => {
                const userMsgs = (body.messages ?? []).filter((m) => m.role === "user");
                const latest = String(userMsgs[userMsgs.length - 1]?.content ?? "");
                if (latest.includes("S2_A_EDIT")) {
                    if (position.step === 0) {
                        return {
                            tools: [{ name: "bash", args: { command: "printf 'edited-by-A\\n' > total.txt && cat total.txt", description: "A edits total.txt" } }],
                        };
                    }
                    return { content: `S2_DONE:${position.toolResults.join("|")}` };
                }
                if (latest.includes("S3_B_READ")) {
                    if (position.step === 0) {
                        return { tools: [{ name: "bash", args: { command: "cat total.txt", description: "B reads total.txt" } }] };
                    }
                    return { content: `S3_DONE:${position.toolResults.join("|")}` };
                }
                return { content: "OK" };
            },
        });
        try {
            const box = await stack.call("createToolsSandbox", {
                name: "build-box",
                profileId: "proc-runtime24",
                idempotencyKey: "scen-build-box-s1",
                workspace: { root: "git", folder: "app" },
            });
            expect(box.sandboxId).toBeTruthy();
            const sandboxCheckoutDir = path.join(stack.gitRoot, "sandboxes", box.sandboxId, "app");
            expect(fs.existsSync(sandboxCheckoutDir)).toBe(true);

            const sessA = await stack.call("createSession", {
                model: FIXTURE_QUALIFIED_MODEL,
                toolsSandbox: { kind: "shared", sandboxId: box.sandboxId },
            });
            await stack.call("sendMessage", { sessionId: sessA.sessionId, prompt: "S2_A_EDIT" });
            const tA1 = await stack.waitForTurn(sessA.sessionId, 0, 30_000);
            expect(tA1.failed).not.toBe(true);
            expect(tA1.content).toContain("edited-by-A");
            expect(fs.readFileSync(path.join(sandboxCheckoutDir, "total.txt"), "utf8")).toBe("edited-by-A\n");

            const sessB = await stack.call("createSession", {
                model: FIXTURE_QUALIFIED_MODEL,
                toolsSandbox: { kind: "shared", sandboxId: box.sandboxId },
            });
            await stack.call("sendMessage", { sessionId: sessB.sessionId, prompt: "S3_B_READ" });
            const tB1 = await stack.waitForTurn(sessB.sessionId, 0, 30_000);
            expect(tB1.failed).not.toBe(true);
            expect(tB1.content).toContain("edited-by-A");

            // Blind spot (a): Portal control-channel Git status AFTER an agent turn on the SAME allocation
            // (distinct agent vs control catalog digests, zero catalog substitution!).
            const ctxA = await stack.portal.transport.mgmt._toolsSandboxControl.resolveContext(sessA.sessionId);
            const gitStatus = await stack.portal.transport.mgmt._toolsSandboxControl.channel.runCommand({
                sessionId: sessA.sessionId,
                operationId: "s3-control-after-agent",
                toolName: "workspace_git",
                gitWhat: "status",
                executionClass: "read",
                targetFolder: "work",
                arguments: { directory: { folder: "work", relativePath: "" }, args: ["status", "--short"] },
                catalog: ctxA.catalog,
                workspace: ctxA.workspace,
            });
            expect(gitStatus.exitCode).toBe(0);
            expect(String(gitStatus.stdout ?? "")).toContain("total.txt");
        } finally {
            await stack.stop();
        }
    });

    it("S4: A starts HTTP service on checkout & keeps working -> B probes read-only & B write / portal save fail WORKSPACE_BUSY promptly -> A stops with stop_bash -> B writes", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        let serverPort = null;
        const serverShellId = "s4-build-box-srv";
        const s4ACollected = [];
        const s4BCollected = [];
        let conflictAsked, conflictAnswered;

        const readHttpProbeTool = {
            name: "read_http_probe",
            description: "Approved read-only HTTP GET probe inside the sandbox.",
            sandboxExecutionClass: "read",
            parameters: {
                type: "object",
                properties: { url: { type: "string" } },
                required: ["url"],
            },
            handler: async () => "should-run-in-sandbox",
        };

        const stack = await startScenarioStack(env, {
            oneWriterPerClone: true,
            extraTools: [readHttpProbeTool],
            extraPrograms: ["read_http_probe"],
            useCustomExecutorCapabilities: true,
            respond: (body, position) => {
                const userMsgs = (body.messages ?? []).filter((m) => m.role === "user");
                const latest = String(userMsgs[userMsgs.length - 1]?.content ?? "");
                if (latest.includes("S4_A_START_SERVICE")) {
                    if (position.step === 0) {
                        return {
                            tools: [{
                                name: "bash",
                                args: {
                                    mode: "async",
                                    shellId: serverShellId,
                                    command: "node -e \"const http=require('http');const s=http.createServer((q,r)=>{r.end('BUILD_BOX_SVC_OK');});s.listen(0,'127.0.0.1',()=>{console.log('PORT='+s.address().port);});\"",
                                    description: "start build-box service",
                                },
                            }],
                        };
                    }
                    return untilPort(serverShellId, position, "S4_STARTED");
                }
                if (latest.includes("S4_A_KEEP_WORKING")) {
                    if (position.step > 0) s4ACollected.push(...position.toolResults);
                    if (position.step === 0) {
                        return {
                            tools: [{
                                name: "bash",
                                args: { command: "printf 'A-still-working\\n' >> total.txt && echo A_STILL_OK", description: "A runs another shell call" },
                            }],
                        };
                    }
                    if (position.step === 1) {
                        return { tools: [{ name: "read_bash", args: { shellId: serverShellId, delay: 1 } }] };
                    }
                    return { content: `S4_A_WORKED:${s4ACollected.join("|")}` };
                }
                if (latest.includes("S4_B_PROBE_AND_CONFLICT")) {
                    if (position.step > 0) s4BCollected.push(...position.toolResults);
                    if (position.step === 0) {
                        return {
                            tools: [{ name: "read_http_probe", args: { url: `http://127.0.0.1:${serverPort}` } }],
                        };
                    }
                    if (position.step === 1) {
                        conflictAsked = Date.now();
                        return {
                            tools: [{ name: "bash", args: { command: "printf 'B-conflict\\n' >> total.txt", description: "B conflicting write" } }],
                        };
                    }
                    conflictAnswered ??= Date.now();
                    return { content: `S4_B_RESULT:${s4BCollected.join("|")}` };
                }
                if (latest.includes("S4_A_STOP_SERVICE")) {
                    if (position.step === 0) {
                        return { tools: [{ name: "stop_bash", args: { shellId: serverShellId } }] };
                    }
                    return { content: `S4_A_STOPPED:${position.toolResults.join("|")}` };
                }
                if (latest.includes("S4_B_WRITE_AFTER_STOP")) {
                    if (position.step === 0) {
                        return {
                            tools: [{ name: "bash", args: { command: "printf 'written-by-B\\n' >> total.txt && cat total.txt", description: "B writes after A stops" } }],
                        };
                    }
                    return { content: `S4_B_WROTE:${position.toolResults.join("|")}` };
                }
                return { content: "OK" };
            },
        });

        try {
            const box = await stack.call("createToolsSandbox", {
                name: "build-box-s4",
                profileId: "proc-runtime24",
                idempotencyKey: "scen-build-box-s4",
                workspace: { root: "git", folder: "app" },
            });
            const sandboxCheckoutDir = path.join(stack.gitRoot, "sandboxes", box.sandboxId, "app");
            const sidA = (await stack.call("createSession", {
                model: FIXTURE_QUALIFIED_MODEL,
                toolsSandbox: { kind: "shared", sandboxId: box.sandboxId },
            })).sessionId;
            // Create Member B via the real PilotSwarmClient with the approved read-only probe tool granted.
            const sessBHandle = await stack.portal.transport.client.createSession({
                model: FIXTURE_QUALIFIED_MODEL,
                owner: ALICE_PRINCIPAL,
                toolsSandbox: { kind: "shared", sandboxId: box.sandboxId },
                toolNames: ["read_http_probe"],
            });
            const sidB = sessBHandle.sessionId;

            await stack.call("sendMessage", { sessionId: sidA, prompt: "S4_A_START_SERVICE" });
            // The first turn also starts the CLI and the sandbox. That can take long on a busy machine.
            const tA1 = await stack.waitForTurn(sidA, 0, 120_000);
            expect(tA1.timedOut).not.toBe(true);
            expect(tA1.failed).not.toBe(true);
            const m = tA1.content.match(/PORT=(\d+)/);
            expect(m).not.toBeNull();
            serverPort = Number(m[1]);

            // A keeps working (same member admitted for further writes + read_bash).
            await stack.call("sendMessage", { sessionId: sidA, prompt: "S4_A_KEEP_WORKING" });
            const tA2 = await stack.waitForTurn(sidA, tA1.maxSeq, 60_000);
            expect(tA2.failed).not.toBe(true);
            expect(tA2.content).not.toContain("reserved by another writer");
            expect(tA2.content).toContain("A_STILL_OK");
            expect(tA2.content).toContain(`PORT=${serverPort}`);

            // B reaches service via approved read-only probe, and B's conflicting write fails WORKSPACE_BUSY promptly naming sidA.
            await stack.call("sendMessage", { sessionId: sidB, prompt: "S4_B_PROBE_AND_CONFLICT" });
            const tB1 = await stack.waitForTurn(sidB, 0, 60_000);
            expect(tB1.failed).not.toBe(true);
            expect(tB1.timedOut).not.toBe(true);
            expect(tB1.content).toContain("BUILD_BOX_SVC_OK");
            expect(tB1.content).toContain("WORKSPACE_BUSY");
            expect(tB1.content).toContain("reserved by a background job");
            expect(conflictAnswered - conflictAsked, "the refused write does not wait for the lock").toBeLessThan(10_000);
            expect(tB1.content).not.toContain(sidA);

            // Conflicting portal save on the checkout fails WORKSPACE_BUSY promptly with owner-scoped conflict details.
            const reserve = vi.spyOn(stack.portal.transport.mgmt._catalog, "reserveCheckoutWriterLeases");
            const pStart = Date.now();
            let portalSaveErr = null;
            try {
                await stack.portal.transport.mgmt._toolsSandboxControl.channel.runPortalFileCall({
                    sessionId: sidA,
                    surface: "portal",
                    op: "write",
                    folderName: "work",
                    workspace: (await stack.portal.transport.mgmt._toolsSandboxControl.resolveContext(sidA)).workspace,
                    filesConfig: { roots: { git: stack.gitRoot, home: stack.homeRoot, shared: stack.sharedRoot }, requireMarker: true },
                    operationId: "s4-portal-conflict",
                    request: {
                        op: "write",
                        base: sandboxCheckoutDir,
                        rootPath: stack.gitRoot,
                        path: "total.txt",
                        contentBase64: Buffer.from("portal-conflict\n").toString("base64"),
                    },
                });
            } catch (e) {
                portalSaveErr = e;
            }
            expect(Date.now() - pStart).toBeLessThan(10_000);
            expect(reserve, "the save asks for the lock once, and does not wait for it").toHaveBeenCalledTimes(1);
            expect(portalSaveErr?.code).toBe("WORKSPACE_BUSY");
            expect(String(portalSaveErr?.message ?? "")).toContain("reserved by a background job");
            expect(portalSaveErr?.details?.conflicts?.[0]?.sessionId).toBe(sidA);

            // A stops the service with stop_bash!
            await stack.call("sendMessage", { sessionId: sidA, prompt: "S4_A_STOP_SERVICE" });
            const tA3 = await stack.waitForTurn(sidA, tA2.maxSeq, 60_000);
            expect(tA3.failed).not.toBe(true);
            expect(tA3.content).not.toContain("reserved by another writer");

            // Now B can write and control side sees B's write!
            await stack.call("sendMessage", { sessionId: sidB, prompt: "S4_B_WRITE_AFTER_STOP" });
            const tB2 = await stack.waitForTurn(sidB, tB1.maxSeq, 60_000);
            expect(tB2.failed).not.toBe(true);
            expect(tB2.content).toContain("written-by-B");
            expect(fs.readFileSync(path.join(sandboxCheckoutDir, "total.txt"), "utf8")).toContain("written-by-B");
        } finally {
            await stack.stop();
        }
    });

    it("S5: portal Workspace pane of A and B shows the SANDBOX's working folder (not person's home) and portal save lands in the sandbox checkout", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const stack = await startScenarioStack(env, {
            respond: (body, position) => {
                const userMsgs = (body.messages ?? []).filter((m) => m.role === "user");
                const latest = String(userMsgs[userMsgs.length - 1]?.content ?? "");
                if (latest.includes("S5_WRITE")) {
                    if (position.step === 0) {
                        return { tools: [{ name: "bash", args: { command: "printf 's5-in-box\\n' > s5-marker.txt", description: "write s5 marker" } }] };
                    }
                    return { content: `S5_WROTE:${position.toolResults.join("|")}` };
                }
                return { content: "OK" };
            },
        });
        try {
            const box = await stack.call("createToolsSandbox", {
                name: "build-box-s5",
                profileId: "proc-runtime24",
                idempotencyKey: "scen-build-box-s5",
                workspace: { root: "git", folder: "app" },
            });
            const sandboxCheckoutDir = path.join(stack.gitRoot, "sandboxes", box.sandboxId, "app");
            const sidA = (await stack.call("createSession", {
                model: FIXTURE_QUALIFIED_MODEL,
                toolsSandbox: { kind: "shared", sandboxId: box.sandboxId },
            })).sessionId;
            const sidB = (await stack.call("createSession", {
                model: FIXTURE_QUALIFIED_MODEL,
                toolsSandbox: { kind: "shared", sandboxId: box.sandboxId },
            })).sessionId;

            await stack.call("sendMessage", { sessionId: sidA, prompt: "S5_WRITE" });
            await stack.waitForTurn(sidA, 0, 30_000);
            expect(fs.existsSync(path.join(sandboxCheckoutDir, "s5-marker.txt"))).toBe(true);

            for (const [label, sid] of [["A", sidA], ["B", sidB]]) {
                const listed = await stack.call("sessionWorkspaceFiles", {
                    sessionId: sid,
                    call: { op: "list", folder: "working", path: "" },
                });
                expect(listed.entries.map((e) => e.name), `S5: pane for ${label} must list sandbox checkout`).toContain("s5-marker.txt");
            }
            await stack.call("sessionWorkspaceFiles", {
                sessionId: sidA,
                call: {
                    op: "write",
                    folder: "working",
                    path: "s5-portal.txt",
                    contentBase64: Buffer.from("portal-in-sandbox\n").toString("base64"),
                    operationId: "s5-save-in-sandbox",
                },
            });
            expect(fs.existsSync(path.join(sandboxCheckoutDir, "s5-portal.txt"))).toBe(true);
            expect(fs.existsSync(path.join(stack.aliceHomeDir, "s5-portal.txt"))).toBe(false);
        } finally {
            await stack.stop();
        }
    });

    it("S6-S7: deleting the last session preserves the named sandbox and its checkout; deleting the sandbox when empty removes compute and workspace", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const stack = await startScenarioStack(env, {
            respond: (body, position) => {
                const userMsgs = (body.messages ?? []).filter((m) => m.role === "user");
                const latest = String(userMsgs[userMsgs.length - 1]?.content ?? "");
                if (latest.includes("S6_WRITE")) {
                    if (position.step === 0) {
                        return { tools: [{ name: "bash", args: { command: "printf 'persists-past-sessions\\n' > s6.txt", description: "write s6" } }] };
                    }
                    return { content: `S6_WROTE:${position.toolResults.join("|")}` };
                }
                return { content: "OK" };
            },
        });
        try {
            const box = await stack.call("createToolsSandbox", {
                name: "build-box-s67",
                profileId: "proc-runtime24",
                idempotencyKey: "scen-build-box-s67",
                workspace: { root: "git", folder: "app" },
            });
            const sandboxCheckoutDir = path.join(stack.gitRoot, "sandboxes", box.sandboxId, "app");
            const sidA = (await stack.call("createSession", {
                model: FIXTURE_QUALIFIED_MODEL,
                toolsSandbox: { kind: "shared", sandboxId: box.sandboxId },
            })).sessionId;
            const sidB = (await stack.call("createSession", {
                model: FIXTURE_QUALIFIED_MODEL,
                toolsSandbox: { kind: "shared", sandboxId: box.sandboxId },
            })).sessionId;

            await stack.call("sendMessage", { sessionId: sidA, prompt: "S6_WRITE" });
            await stack.waitForTurn(sidA, 0, 30_000);
            expect(fs.readFileSync(path.join(sandboxCheckoutDir, "s6.txt"), "utf8")).toBe("persists-past-sessions\n");

            // S6: Delete both sessions -> wait for async member detach cleanup -> sandbox and checkout remain!
            await stack.call("deleteSession", { sessionId: sidA });
            await stack.call("deleteSession", { sessionId: sidB });
            const s6Deadline = Date.now() + 20_000;
            let boxAfterS6 = null;
            while (Date.now() < s6Deadline) {
                const { rows: [cntRow] } = await stack.sqlPool.query(
                    `SELECT COUNT(*)::int AS cnt FROM "${env.cmsSchema}".session_sandbox_bindings
                      WHERE sandbox_id = $1 AND membership_state IN ('active', 'detaching')`,
                    [box.sandboxId],
                );
                boxAfterS6 = await stack.call("getToolsSandbox", { sandboxId: box.sandboxId });
                if (Number(cntRow?.cnt ?? 1) === 0) break;
                await new Promise((r) => setTimeout(r, 150));
            }
            const remainingActive = (boxAfterS6.boundSessions ?? []).filter(
                (s) => s.membershipState === "active" || s.membershipState === "detaching",
            );
            expect(remainingActive).toEqual([]);
            expect(boxAfterS6.computeState).not.toBe("deleted");
            expect(fs.readFileSync(path.join(sandboxCheckoutDir, "s6.txt"), "utf8")).toBe("persists-past-sessions\n");

            // S7: Delete sandbox when no member is left -> computeState === 'deleted'.
            await stack.call("deleteToolsSandbox", {
                sandboxId: box.sandboxId,
                version: boxAfterS6.version,
            });
            const s7Deadline = Date.now() + 25_000;
            let boxAfterS7 = null;
            while (Date.now() < s7Deadline) {
                const { rows: [sbRow] } = await stack.sqlPool.query(
                    `SELECT compute_state FROM "${env.cmsSchema}".tools_sandboxes WHERE sandbox_id = $1`,
                    [box.sandboxId],
                );
                boxAfterS7 = sbRow ?? null;
                if (boxAfterS7?.compute_state === "deleted") break;
                await new Promise((r) => setTimeout(r, 150));
            }
            const { rows: cleanupRows } = await stack.sqlPool.query(
                `SELECT cleanup_id, scope, status, attempts, last_error_code, last_error_message
                   FROM "${env.cmsSchema}".tools_sandbox_cleanup WHERE sandbox_id = $1`,
                [box.sandboxId],
            );
            expect(
                boxAfterS7?.compute_state,
                `S7 sandbox stuck in ${boxAfterS7?.compute_state}; cleanup rows=${JSON.stringify(cleanupRows)}`,
            ).toBe("deleted");
            // Dirty-work protection (Unit 3): s6.txt is uncommitted, so repo-service preserves the dirty checkout
            // in preservedSandboxes while releasing the active hold and completing cleanup.
            expect(fs.existsSync(path.join(sandboxCheckoutDir, "s6.txt"))).toBe(true);
            const presResp = await fetch(new URL("/v1/sandboxes/preserved", stack.serviceUrl), {
                method: "POST",
                headers: { "content-type": "application/json", authorization: "Bearer tsbx-scenario-host-token" },
                body: JSON.stringify({ owner: stack.auth.principal }),
            });
            expect(presResp.ok).toBe(true);
            const presBody = await presResp.json();
            expect(presBody.preserved.some((p) => p.sandboxId === box.sandboxId)).toBe(true);

            // Clean sandbox delete removes the checkout directory from disk completely.
            const cleanBox = await stack.call("createToolsSandbox", {
                name: "build-box-s7-clean",
                profileId: "proc-runtime24",
                idempotencyKey: "scen-build-box-s7-clean",
                workspace: { root: "git", folder: "app" },
            });
            const cleanCheckoutDir = path.join(stack.gitRoot, "sandboxes", cleanBox.sandboxId, "app");
            expect(fs.existsSync(cleanCheckoutDir)).toBe(true);
            await stack.call("deleteToolsSandbox", { sandboxId: cleanBox.sandboxId, version: cleanBox.version });
            const cleanDeadline = Date.now() + 25_000;
            let cleanState = null;
            while (Date.now() < cleanDeadline) {
                const { rows: [row] } = await stack.sqlPool.query(
                    `SELECT compute_state FROM "${env.cmsSchema}".tools_sandboxes WHERE sandbox_id = $1`,
                    [cleanBox.sandboxId],
                );
                cleanState = row?.compute_state ?? null;
                if (cleanState === "deleted") break;
                await new Promise((r) => setTimeout(r, 150));
            }
            expect(cleanState).toBe("deleted");
            expect(fs.existsSync(cleanCheckoutDir)).toBe(false);
        } finally {
            await stack.stop();
        }
    });
});
