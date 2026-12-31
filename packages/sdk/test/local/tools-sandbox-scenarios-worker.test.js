/**
 * ToolsSandbox End-to-End Scenarios — Worker Mode Control (W1=D1, W3=D3, W4=D4 + main statement count parity).
 *
 * Real startup paths only (real worker, session-manager, PortalRuntime + HTTP router,
 * example repo-service, PG16, scripted model; NO managed ToolsSandboxProvider).
 *
 * Run all:
 *   npm exec --workspace=packages/sdk -- vitest run test/local/tools-sandbox-scenarios-worker.test.js
 * Run one step:
 *   npm exec --workspace=packages/sdk -- vitest run test/local/tools-sandbox-scenarios-worker.test.js -t "W1:"
 */
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { useSuiteEnv } from "../helpers/local-env.js";
import {
    FIXTURE_QUALIFIED_MODEL,
    startScenarioStack,
} from "../helpers/tools-sandbox-scenario-harness.mjs";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 120_000;

function spySandboxQueriesOnPool(pool, bucket) {
    const origQuery = pool.query.bind(pool);
    const origConnect = pool.connect.bind(pool);
    const inspect = (args) => {
        const sql = typeof args[0] === "string" ? args[0] : args[0]?.text ?? "";
        if (/managed_tool_calls|checkout_writer_leases|tools_sandbox_cleanup/i.test(sql)) {
            bucket.push(sql);
        }
    };
    pool.query = (...args) => { inspect(args); return origQuery(...args); };
    pool.connect = async (...args) => {
        const client = await origConnect(...args);
        if (client && typeof client.query === "function" && !client.__psScenarioSpy) {
            const cOrig = client.query.bind(client);
            client.__psScenarioSpy = true;
            client.query = (...cArgs) => { inspect(cArgs); return cOrig(...cArgs); };
        }
        return client;
    };
    return () => {
        pool.query = origQuery;
        pool.connect = origConnect;
    };
}

describe("ToolsSandbox Scenarios — Worker Mode Control", () => {
    it("W1 + W3 + W4: Worker session with NO workspace writes to person's home, runs background server + follow-up + stop, portal Workspace pane lists/reads/saves, and costs zero sandbox queries", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        let serverPort = null;
        let serverPid = null;
        const stack = await startScenarioStack(env, {
            workerOnly: true,
            respond: (body, position) => {
                const userMsgs = (body.messages ?? []).filter((m) => m.role === "user");
                const latest = String(userMsgs[userMsgs.length - 1]?.content ?? "");
                if (latest.includes("W1_WRITE_HOME")) {
                    if (position.step === 0) {
                        return {
                            tools: [{
                                name: "bash",
                                args: { command: "printf 'w1-from-worker\\n' > w1-home.txt && cat w1-home.txt", description: "write home on worker" },
                            }],
                        };
                    }
                    return { content: `W1_OK:${position.toolResults.join("|")}` };
                }
                if (latest.includes("W3_BG_SERVER")) {
                    if (position.step === 0) {
                        return {
                            tools: [{
                                name: "bash",
                                args: {
                                    command: "node -e \"const http=require('http');const s=http.createServer((q,r)=>{r.end('W3_ALIVE');});s.listen(0,'127.0.0.1',()=>{require('fs').writeFileSync('w3.port', String(s.address().port));});\" >/dev/null 2>&1 & echo BG_PID=$!; for i in $(seq 100); do [ -s w3.port ] && break; sleep 0.1; done; echo PORT=$(cat w3.port)",
                                    description: "start bg server on worker",
                                },
                            }],
                        };
                    }
                    return { content: `W3_STARTED:${position.toolResults.join("|")}` };
                }
                if (latest.includes("W3_USE_AND_STOP")) {
                    if (position.step === 0) {
                        return {
                            tools: [{
                                name: "bash",
                                args: {
                                    command: `node -e "fetch('http://127.0.0.1:${serverPort}').then(r=>r.text()).then(t=>console.log('GOT='+t))" && kill ${serverPid} && echo W3_STOPPED`,
                                    description: "reach and stop worker bg server",
                                },
                            }],
                        };
                    }
                    return { content: `W3_DONE:${position.toolResults.join("|")}` };
                }
                if (latest.includes("W4_READ_PORTAL_SAVE")) {
                    if (position.step === 0) {
                        return { tools: [{ name: "bash", args: { command: "cat w1-home.txt", description: "read portal save" } }] };
                    }
                    return { content: `W4_SAW:${position.toolResults.join("|")}` };
                }
                return { content: "OK" };
            },
        });

        const unexpectedSandboxSql = [];
        const restoreWorkerSpy = spySandboxQueriesOnPool(stack.worker._catalog.pool, unexpectedSandboxSql);
        const restorePortalSpy = spySandboxQueriesOnPool(stack.portal.transport.mgmt._catalog.pool, unexpectedSandboxSql);
        try {
            // ── W1 (D1 control): Worker session with NO workspace writes in Alice's home ──
            const created = await stack.call("createSession", {
                model: FIXTURE_QUALIFIED_MODEL,
            });
            const sid = created.sessionId;

            await stack.call("sendMessage", { sessionId: sid, prompt: "W1_WRITE_HOME" });
            const t1 = await stack.waitForTurn(sid, 0, 30_000);
            expect(t1.failed).not.toBe(true);
            expect(t1.content).toContain("w1-from-worker");
            expect(fs.readFileSync(path.join(stack.aliceHomeDir, "w1-home.txt"), "utf8")).toBe("w1-from-worker\n");

            // ── W3 (D3 control): Start background server, reach it in follow-up shell call, stop it ──
            await stack.call("sendMessage", { sessionId: sid, prompt: "W3_BG_SERVER" });
            const t2 = await stack.waitForTurn(sid, t1.maxSeq, 30_000);
            expect(t2.failed).not.toBe(true);
            const pm = t2.content.match(/PORT=(\d+)/);
            const pidm = t2.content.match(/BG_PID=(\d+)/);
            expect(pm).not.toBeNull();
            expect(pidm).not.toBeNull();
            serverPort = Number(pm[1]);
            serverPid = Number(pidm[1]);

            await stack.call("sendMessage", { sessionId: sid, prompt: "W3_USE_AND_STOP" });
            const t3 = await stack.waitForTurn(sid, t2.maxSeq, 30_000);
            expect(t3.failed).not.toBe(true);
            expect(t3.content).toContain("GOT=W3_ALIVE");
            expect(t3.content).toContain("W3_STOPPED");

            // ── W4 (D4 control): Portal Workspace pane lists, reads, saves; shell sees save ──
            const listed = await stack.call("sessionWorkspaceFiles", {
                sessionId: sid,
                call: { op: "list", folder: "working", path: "" },
            });
            expect(listed.entries.map((e) => e.name)).toContain("w1-home.txt");
            const read = await stack.call("sessionWorkspaceFiles", {
                sessionId: sid,
                call: { op: "read", folder: "working", path: "w1-home.txt" },
            });
            expect(Buffer.from(read.contentBase64, "base64").toString("utf8")).toBe("w1-from-worker\n");

            await stack.call("sessionWorkspaceFiles", {
                sessionId: sid,
                call: {
                    op: "write",
                    folder: "working",
                    path: "w1-home.txt",
                    contentBase64: Buffer.from("w4-portal-save\n").toString("base64"),
                    ifMatch: read.etag,
                },
            });

            await stack.call("sendMessage", { sessionId: sid, prompt: "W4_READ_PORTAL_SAVE" });
            const t4 = await stack.waitForTurn(sid, t3.maxSeq, 30_000);
            expect(t4.failed).not.toBe(true);
            expect(t4.content).toContain("w4-portal-save");

            // Zero sandbox journal/lease/cleanup/heartbeat queries executed on the Worker-only stamp!
            expect(unexpectedSandboxSql).toEqual([]);
        } finally {
            restoreWorkerSpy();
            restorePortalSpy();
            await stack.stop();
        }
    });
});
