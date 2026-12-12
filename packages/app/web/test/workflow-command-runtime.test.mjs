/**
 * Workflow updateWorkflow (POST /api/v1/sessions/:sessionId/workflow/commands;
 * design 04, R26, D11; INACTIVE unless the deployment enables it): one
 * protocol row, access session:manage. The portal runtime's session gate
 * decides first, with not-found privacy, and it is enforced even while the
 * ownership switch is off (a new capability, as session:share is); then the
 * transport runs the command with the signed-in caller as its principal,
 * never an actor taken from the request. Over HTTP, a refusal keeps its code
 * and status, its details when the adapter marks them safe to show, and the
 * message of the inactive 501; both HTTP-backed clients send the command in
 * the body and carry the details back.
 *
 * Run: node --test web/test/workflow-command-runtime.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import { WebPilotSwarmManagementClient } from "pilotswarm-sdk";
import { ApiClient, HttpApiTransport } from "pilotswarm-sdk/api";

import { createApiRouter } from "../api/router.js";
import { PortalRuntime } from "../runtime.js";

test("updateWorkflow is one POST session:manage operation: the session in the path, the command in the body", async () => {
    const { OPERATIONS } = await import("../../../sdk/api/src/protocol.js");
    const op = OPERATIONS.find((entry) => entry.name === "updateWorkflow");
    assert.ok(op, "updateWorkflow is a protocol operation");
    assert.deepEqual({ access: op.access, method: op.method, path: op.path, params: op.params }, {
        access: "session:manage", method: "POST", path: "/sessions/:sessionId/workflow/commands",
        params: { sessionId: { in: "path", name: "sessionId" }, command: { in: "body" }, originatingSessionId: { in: "body" } },
    });
});

/** A runtime whose transport knows alice's private session s1, bob-shared session shared (shared_write), and missing (none). */
function runtimeWith({ enforce }) {
    const calls = [];
    const audits = [];
    const runtime = new PortalRuntime({ store: "sqlite::memory:", mode: "local" });
    runtime.start = async () => {};
    runtime.authz = { ...runtime.authz, enforce };
    const owner = { provider: "dev", subject: "alice" };
    runtime.transport = {
        getSessionIdentities: async () => new Map(),
        getSessionAccess: async (sessionId, viewer) => (sessionId === "missing" ? null : {
            identityMode: "managed", rootSessionId: sessionId,
            isSystem: false,
            visibility: sessionId === "shared" ? "shared_write" : "private",
            owner: { ...owner, displayName: "Alice" },
            viewerIsOwner: viewer.provider === owner.provider && viewer.subject === owner.subject,
            viewerShareAccess: null,
        }),
        recordAuthzAudit: async (entry) => { audits.push(entry); },
        updateWorkflow: async (sessionId, command, options) => {
            calls.push([sessionId, command, options]);
            return { workflowId: sessionId, operation: command?.operation ?? null };
        },
        sendWorkflowInput: async (sessionId, input, options) => {
            calls.push(["sendWorkflowInput", sessionId, input, options]);
            return {
                replayed: false,
                workflowId: sessionId,
                runId: input?.runId ?? "run-1",
                messageId: "msg-1",
                senderSessionId: options?.principal ? `person:user:${options.principal.provider}:${options.principal.subject}` : "person:system:management-client",
                operationId: input?.operationId ?? "op-1",
                contract: input?.contract ?? "Deploy@1",
                requestSha256: "req-sha",
                payloadSha256: "pay-sha",
                acceptedAt: "2026-11-27T00:00:00.000Z",
                expiresAt: "2026-11-28T00:00:00.000Z",
                claimedBy: { nodeExecutionId: "nx-1", stateId: "await_signal" },
            };
        },
    };
    return { runtime, calls, audits };
}

const as = (subject, role = "user") => ({ principal: { provider: "dev", subject }, authorization: { role } });

test("the Portal still offers and sends an owner answer after approval owner masking", async () => {
    const { runtime, calls } = runtimeWith({ enforce: true });
    const { workflowApprovalView } = await import("../../ui/core/src/workflow-commands.js");
    const { NodeSdkTransport } = await import("../../host/src/node-sdk-transport.js");
    const approval = { approvalId: "visit", status: "pending", owner: { by: "a person", name: "Alice" },
        deadlineAt: new Date(Date.now() + 172800000).toISOString(), mayAnswer: true, answerReason: null };
    const mgmt = { readWorkflow: async (_id, _options, context) => ({
        run: { runId: "run", mode: "live", status: "running",
            nodeExecutions: [{ approval: { ...approval, viewerIsPinnedOwner: context?.principal?.subject === "alice" } }] },
        personCommands: { operations: ["approval_respond"] },
    }) };
    runtime.transport.readWorkflow = NodeSdkTransport.prototype.readWorkflow.bind({ mgmt });
    const view = await runtime.call("readWorkflow", { sessionId: "shared" }, as("alice"));
    const shown = workflowApprovalView(view, view.run.nodeExecutions[0]);
    assert.equal(shown.mayAnswer, true);
    assert.equal(shown.ownerLabel, "Alice");
    assert.deepEqual(shown.owner, approval.owner);
    const command = { operation: "approval_respond", approval_id: "visit", decision: "approved" };
    await runtime.call("updateWorkflow", { sessionId: "shared", command }, as("alice"));
    assert.deepEqual(calls, [["shared", command, { principal: { provider: "dev", subject: "alice" }, identityAccess: { owner: { provider: "dev", subject: "alice" } } }]]);
});

test("approval reads distinguish owner consent from admin management and shared writing", async () => {
    const { runtime } = runtimeWith({ enforce: true });
    let pinnedSubject = "alice";
    // The SDK read judged the run, branch and deadline (by PostgreSQL's clock): Web applies the viewer's access only.
    let approval = { approvalId: "visit", status: "pending", owner: { by: "a person" },
        deadlineAt: new Date(Date.now() + 172800000).toISOString(), mayAnswer: true, answerReason: null };
    const run = { runId: "run", mode: "live", status: "running" };
    runtime.transport.readWorkflow = async (_id, _options, context) => ({ run: { ...run, nodeExecutions: [{ approval: {
        ...approval, viewerIsPinnedOwner: context?.principal?.subject === pinnedSubject,
    } }] }, personCommands: { operations: ["approval_respond"], restriction: null } });
    const read = async (subject, role = "user") => {
        const view = await runtime.call("readWorkflow", { sessionId: "shared" }, as(subject, role));
        assert.equal(view.personCommands.approvals, undefined);
        return view.run.nodeExecutions[0].approval;
    };
    assert.equal((await read("alice")).mayAnswer, true);
    assert.equal((await read("ada", "admin")).mayAnswer, false);
    assert.equal((await read("bob")).mayAnswer, false);
    pinnedSubject = "previous-owner";
    assert.equal((await read("alice")).mayAnswer, false);
    pinnedSubject = "alice";
    // Web keeps the SDK's answer: it never judges the deadline or the run on its own clock.
    approval.deadlineAt = "2020-01-01T00:00:00Z";
    run.stop = { reason: null };
    assert.equal((await read("alice")).mayAnswer, true);
    approval = { ...approval, mayAnswer: false, answerReason: "The approval deadline has passed." };
    assert.deepEqual(await read("alice").then(({ mayAnswer, answerReason }) => ({ mayAnswer, answerReason })),
        { mayAnswer: false, answerReason: "The approval deadline has passed." });
});

for (const enforce of [true, false]) {
    test(`the session:manage gate decides first, owner or admin only, with not-found privacy (ownership switch ${enforce ? "on" : "off"})`, async () => {
        const { runtime, calls, audits } = runtimeWith({ enforce });
        const command = { operation: "pause", operation_id: "p-1", actor: { kind: "agent", sessionId: "s9" } };
        // The owner commands it; the transport gets the command as it is and the signed-in caller as the principal.
        assert.deepEqual(await runtime.call("updateWorkflow", { sessionId: "s1", command }, as("alice")), { workflowId: "s1", operation: "pause" });
        assert.deepEqual(calls, [["s1", command, { principal: { provider: "dev", subject: "alice" }, identityAccess: { owner: { provider: "dev", subject: "alice" } } }]]);
        // Someone who cannot see it, someone it is shared with for writing, and a session that does not exist: refused, even
        // with the switch off, and nothing reaches the transport.
        for (const [sessionId, subject] of [["s1", "bob"], ["shared", "bob"], ["missing", "alice"]]) {
            await assert.rejects(runtime.call("updateWorkflow", { sessionId, command }, as(subject)),
                (error) => (error.status === 404 && error.code === "NOT_FOUND") || (error.status === 403 && error.code === "FORBIDDEN"),
                `${sessionId} as ${subject}`);
        }
        assert.equal(calls.length, 1);
        assert.ok(audits.some((entry) => entry.action === "updateWorkflow" && entry.decision === "deny"));
        // An admin outside the owner's visibility commands it, audited as break-glass, as the admin.
        await runtime.call("updateWorkflow", { sessionId: "s1", command }, as("ada", "admin"));
        assert.deepEqual(calls.at(-1)[2], { principal: { provider: "dev", subject: "ada" }, identityAccess: { owner: { provider: "dev", subject: "ada" } } });
        assert.ok(audits.some((entry) => entry.action === "updateWorkflow" && entry.sessionId === "s1" && entry.decision === "break_glass"));
        // The session a command comes from, when the caller names one, is passed on to the client (review SF-2).
        await runtime.call("updateWorkflow", { sessionId: "s1", command, originatingSessionId: "node-owner" }, as("alice"));
        assert.deepEqual(calls.at(-1)[2], { principal: { provider: "dev", subject: "alice" }, identityAccess: { owner: { provider: "dev", subject: "alice" } }, originatingSessionId: "node-owner" });
    });
}

/** The generated HTTP route over the real runtime gate, with a transport that answers or refuses as the adapter does. */
async function routeHarness(answer) {
    const owner = { provider: "dev", subject: "alice" };
    const calls = [];
    const runtime = new PortalRuntime({ store: "sqlite::memory:", mode: "local" });
    runtime.start = async () => {};
    runtime.authz = { ...runtime.authz, enforce: false };
    runtime.transport = {
        getSessionIdentities: async () => new Map(),
        getSessionAccess: async (sessionId, viewer) => ({
            identityMode: "managed", rootSessionId: sessionId, isSystem: false, visibility: "private", owner: { ...owner, displayName: "Alice" },
            viewerIsOwner: viewer.provider === owner.provider && viewer.subject === owner.subject, viewerShareAccess: null,
        }),
        recordAuthzAudit: async () => {},
        updateWorkflow: async (sessionId, command, options) => { calls.push([sessionId, command, options]); return answer(command); },
    };
    const requireAuth = (req, _res, next) => {
        const subject = String(req.headers["x-test-user"] || "alice");
        req.auth = { principal: { provider: "dev", subject }, authorization: { allowed: true, role: "user", reason: "test", matchedGroups: [] } };
        next();
    };
    const app = express();
    app.use(express.json());
    app.use("/api/v1", createApiRouter({ runtime, requireAuth }));
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    return { calls, origin, close: () => new Promise((resolve) => server.close(resolve)) };
}

const refusal = (code, status, message, extra = {}) => Object.assign(new Error(message), { code, status, ...extra });

test("over HTTP: the receipt, the refusals with their status and safe details, the inactive 501's message, through both clients", async () => {
    const h = await routeHarness((command) => {
        if (command.operation === "set_vars") {
            throw refusal("WORKFLOW_HUMAN_INPUT_DENIED", 403, "Session w runs a step of workflow c: people cannot change its definition, inputs, runs or tests.",
                { details: { sessionId: "w", action: "workflow", controllingSessionId: "P" }, exposeDetails: true });
        }
        if (command.operation === "start") throw refusal("WORKFLOW_COMMANDS_UNAVAILABLE", 501, "This deployment does not take workflow commands from people yet.", { expose: true });
        if (command.operation === "publish") throw refusal("REVISION_CONFLICT", 409, "The definition is at revision 2, not 1.", { details: { currentRevision: 2 } });
        return { workflowId: "w", operation: command.operation, replayed: false };
    });
    try {
        const post = async (command, subject = "alice") => {
            const response = await fetch(`${h.origin}/api/v1/sessions/w/workflow/commands`, {
                method: "POST", headers: { "content-type": "application/json", "x-test-user": subject }, body: JSON.stringify({ command }),
            });
            return { status: response.status, body: await response.json() };
        };
        const ok = await post({ operation: "pause", operation_id: "p-1" });
        assert.equal(ok.status, 200);
        assert.deepEqual(ok.body, { ok: true, result: { workflowId: "w", operation: "pause", replayed: false } });
        assert.deepEqual(h.calls[0], ["w", { operation: "pause", operation_id: "p-1" }, { principal: { provider: "dev", subject: "alice" }, identityAccess: { owner: { provider: "dev", subject: "alice" } } }]);

        const denied = await post({ operation: "set_vars", operation_id: "k-1" });
        assert.equal(denied.status, 403);
        assert.deepEqual(denied.body.error, { code: "WORKFLOW_HUMAN_INPUT_DENIED", message: denied.body.error.message,
            details: { sessionId: "w", action: "workflow", controllingSessionId: "P" } });
        assert.match(denied.body.error.message, /people cannot change its definition/);
        // Details not marked safe to show stay on the server; an exposed 5xx keeps its message.
        const conflict = await post({ operation: "publish", operation_id: "x-1" });
        assert.deepEqual([conflict.status, conflict.body.error], [409, { code: "REVISION_CONFLICT", message: "The definition is at revision 2, not 1." }]);
        const inactive = await post({ operation: "start", operation_id: "s-1" });
        assert.deepEqual([inactive.status, inactive.body.error], [501, { code: "WORKFLOW_COMMANDS_UNAVAILABLE",
            message: "This deployment does not take workflow commands from people yet." }]);
        // Another user cannot command alice's workflow, even with the ownership switch off.
        const hidden = await post({ operation: "pause", operation_id: "p-2" }, "bob");
        assert.deepEqual([hidden.status, hidden.body.error.code], [404, "NOT_FOUND"]);
        assert.equal(h.calls.length, 4);

        // Both HTTP-backed clients send the command in the body and carry the refusal's details back.
        const api = new ApiClient({ apiUrl: h.origin, fetchImpl: (url, init = {}) =>
            fetch(url, { ...init, headers: { ...init.headers, "x-test-user": "alice" } }) });
        const transport = new HttpApiTransport({ api });
        assert.deepEqual(await transport.updateWorkflow("w", { operation: "resume", operation_id: "r-1" }), { workflowId: "w", operation: "resume", replayed: false });
        const web = new WebPilotSwarmManagementClient({ api });
        await assert.rejects(web.updateWorkflow("w", { operation: "set_vars", operation_id: "k-2" }), (error) => error.code === "WORKFLOW_HUMAN_INPUT_DENIED"
            && error.status === 403 && error.details?.controllingSessionId === "P");
        assert.deepEqual(h.calls.slice(-2).map(([sessionId, command]) => [sessionId, command.operation]), [["w", "resume"], ["w", "set_vars"]]);
    } finally {
        await h.close();
    }
});

for (const enforce of [true, false]) {
    test(`readWorkflow adds the caller's own command decision to the commands a workflow takes from people, and nothing else (ownership switch ${enforce ? "on" : "off"})`, async () => {
        const { runtime, calls } = runtimeWith({ enforce });
        let personCommands = { operations: ["pause", "resume", "cancel"], restriction: null, run: { runId: "r1", stop: false } };
        const reads = [];
        runtime.transport.readWorkflow = async (sessionId, options) => {
            reads.push([sessionId, options]);
            return { workflowId: sessionId, runs: [], run: null, ...(personCommands ? { personCommands } : {}) };
        };
        // The owner and an admin may command it: updateWorkflow's own gate, decided on the read's access.
        const owned = await runtime.call("readWorkflow", { sessionId: "s1" }, as("alice"));
        assert.deepEqual(owned.personCommands, { ...personCommands, viewer: { allowed: true, reason: null } });
        assert.deepEqual((await runtime.call("readWorkflow", { sessionId: "s1" }, as("ada", "admin"))).personCommands.viewer, { allowed: true, reason: null });
        // Someone it is shared with for writing reads it, and is told that only its owner or an admin commands it.
        const shared = await runtime.call("readWorkflow", { sessionId: "shared" }, as("bob"));
        assert.equal(shared.personCommands.viewer.allowed, false);
        assert.match(shared.personCommands.viewer.reason, /^Only the session owner \(Alice\)/);
        assert.deepEqual(shared.personCommands.operations, ["pause", "resume", "cancel"], "what the workflow takes is the server's, unchanged");
        // A draft's YAML is for those who may change it: the owner and an admin get it, a reader does not.
        const draft = { revision: 2, definitionHash: "h2", yaml: "apiVersion: pilotswarm.dev/v1\n" };
        personCommands = { operations: ["replace_definition", "publish"], restriction: null, run: null, draft };
        assert.deepEqual((await runtime.call("readWorkflow", { sessionId: "s1" }, as("alice"))).personCommands.draft, draft);
        assert.deepEqual((await runtime.call("readWorkflow", { sessionId: "s1" }, as("ada", "admin"))).personCommands.draft, draft);
        const reader = (await runtime.call("readWorkflow", { sessionId: "shared" }, as("bob"))).personCommands;
        assert.equal(Object.hasOwn(reader, "draft"), false, "a reader gets no YAML");
        assert.deepEqual(reader.operations, ["replace_definition", "publish"]);
        assert.equal(reader.viewer.allowed, false);
        // A read model without it (the deployment takes no person's commands) is returned as it is, with the viewer's
        // owner-only decision that every overview read carries (review SF-D4).
        personCommands = null;
        const plain = await runtime.call("readWorkflow", { sessionId: "s1" }, as("alice"));
        assert.deepEqual(plain, { workflowId: "s1", runs: [], run: null, ownerOnlyArtifacts: { readable: true } });
        assert.equal(reads.length, 7);
        assert.equal(calls.length, 0, "reading sends no command");
    });
}

test("sendWorkflowInput is one POST session:manage operation with camelCase body params", async () => {
    const { OPERATIONS } = await import("../../../sdk/api/src/protocol.js");
    const op = OPERATIONS.find((entry) => entry.name === "sendWorkflowInput");
    assert.ok(op, "sendWorkflowInput is a protocol operation");
    assert.deepEqual({ access: op.access, method: op.method, path: op.path, params: op.params }, {
        access: "session:manage",
        method: "POST",
        path: "/sessions/:sessionId/workflow/inputs",
        params: {
            sessionId: { in: "path", name: "sessionId" },
            contract: { in: "body" },
            payload: { in: "body" },
            correlation: { in: "body" },
            operationId: { in: "body" },
            ttlSeconds: { in: "body" },
            runId: { in: "body" },
            originatingSessionId: { in: "body" },
        },
    });
});

for (const enforce of [true, false]) {
    test(`sendWorkflowInput enforces session:manage (owner/admin only) even with ownership switch ${enforce ? "on" : "off"}`, async () => {
        const { runtime, calls, audits } = runtimeWith({ enforce });
        const input = { contract: "Deploy@1", payload: null, operationId: "op-1", correlation: { ticket: "T-1" }, ttlSeconds: 60 };
        const receipt = await runtime.call("sendWorkflowInput", { sessionId: "s1", ...input }, as("alice"));
        assert.equal(receipt.workflowId, "s1");
        assert.equal(receipt.senderSessionId, "person:user:dev:alice");
        assert.equal(calls.length, 1);
        assert.equal(calls[0][1], "s1");
        assert.equal(calls[0][2].payload, null);
        assert.deepEqual(calls[0][3], { principal: { provider: "dev", subject: "alice" }, identityAccess: { owner: { provider: "dev", subject: "alice" } } });

        // Unrelated user -> 404 NOT_FOUND; shared_write user -> 403 FORBIDDEN; missing -> 404 NOT_FOUND.
        await assert.rejects(runtime.call("sendWorkflowInput", { sessionId: "s1", ...input }, as("bob")),
            (err) => err.status === 404 && err.code === "NOT_FOUND");
        await assert.rejects(runtime.call("sendWorkflowInput", { sessionId: "shared", ...input }, as("bob")),
            (err) => err.status === 403 && err.code === "FORBIDDEN");
        await assert.rejects(runtime.call("sendWorkflowInput", { sessionId: "missing", ...input }, as("alice")),
            (err) => err.status === 404 && err.code === "NOT_FOUND");
        assert.equal(calls.length, 1);
        assert.ok(audits.some((entry) => entry.action === "sendWorkflowInput" && entry.decision === "deny"));

        // Admin succeeds with break-glass audit.
        await runtime.call("sendWorkflowInput", { sessionId: "s1", ...input }, as("ada", "admin"));
        assert.deepEqual(calls.at(-1)[3], { principal: { provider: "dev", subject: "ada" }, identityAccess: { owner: { provider: "dev", subject: "ada" } } });
        assert.ok(audits.some((entry) => entry.action === "sendWorkflowInput" && entry.sessionId === "s1" && entry.decision === "break_glass"));

        // originatingSessionId forwarded to transport.
        await runtime.call("sendWorkflowInput", { sessionId: "s1", ...input, originatingSessionId: "agent-1" }, as("alice"));
        assert.deepEqual(calls.at(-1)[3], { principal: { provider: "dev", subject: "alice" }, identityAccess: { owner: { provider: "dev", subject: "alice" } }, originatingSessionId: "agent-1" });
    });
}

test("sendWorkflowInput over HTTP: preserves falsy payloads, forged sessionId cannot override path, details & error codes flow through both clients", async () => {
    const owner = { provider: "dev", subject: "alice" };
    const calls = [];
    const runtime = new PortalRuntime({ store: "sqlite::memory:", mode: "local" });
    runtime.start = async () => {};
    runtime.authz = { ...runtime.authz, enforce: false };
    runtime.transport = {
        getSessionIdentities: async () => new Map(),
        getSessionAccess: async (sessionId, viewer) => ({
            identityMode: "managed", rootSessionId: sessionId, isSystem: false, visibility: "private", owner: { ...owner, displayName: "Alice" },
            viewerIsOwner: viewer.provider === owner.provider && viewer.subject === owner.subject, viewerShareAccess: null,
        }),
        recordAuthzAudit: async () => {},
        sendWorkflowInput: async (sessionId, input, options) => {
            calls.push([sessionId, input, options]);
            if (options?.originatingSessionId) throw refusal("FORBIDDEN", 403, "Agent sessions must use native send_workflow_input.");
            if (input.contract === "InvalidSchema@1") throw refusal("INPUT_INVALID", 400, "Payload mismatch.", { details: [{ path: "/x", message: "bad" }], exposeDetails: true });
            if (input.contract === "BoundOnly@1") throw refusal("UNSUPPORTED_CONTRACT", 409, "Bound only.", { details: { receives: ["Deploy@1"] }, exposeDetails: true });
            if (input.contract === "Full@1") throw refusal("INBOX_FULL", 429, "Inbox full.", { details: { unconsumed: 20 }, exposeDetails: true });
            if (input.contract === "Subtree@1") throw refusal("WORKFLOW_HUMAN_INPUT_DENIED", 403, "Subtree denied.", { details: { controllingSessionId: "P" }, exposeDetails: true });
            if (input.contract === "Off@1") throw refusal("WORKFLOW_COMMANDS_UNAVAILABLE", 501, "Disabled.", { expose: true });
            if (input.contract === "Ended@1") throw refusal("RUN_ENDED", 409, "Run ended.");
            if (input.contract === "Conflict@1") throw refusal("OPERATION_CONFLICT", 409, "Conflict.");
            if (input.contract === "BadCmd@1") throw refusal("WORKFLOW_COMMAND_INVALID", 400, "Bad ttlSeconds.");
            return {
                replayed: input.operationId === "replay-1",
                workflowId: sessionId,
                runId: "r-1",
                messageId: "m-1",
                senderSessionId: `person:user:${options.principal.provider}:${options.principal.subject}`,
                operationId: input.operationId,
                contract: input.contract,
                requestSha256: "req",
                payloadSha256: "pay",
                acceptedAt: "2026-11-27T00:00:00.000Z",
                expiresAt: "2026-11-28T00:00:00.000Z",
                claimedBy: { nodeExecutionId: "nx-1", stateId: "await_signal" },
            };
        },
    };
    const requireAuth = (req, res, next) => {
        if (req.headers["x-test-unauth"] === "1") {
            return res.status(401).json({ ok: false, error: { code: "PORTAL_AUTH_REQUIRED", message: "Sign in required." } });
        }
        const subject = String(req.headers["x-test-user"] || "alice");
        req.auth = { principal: { provider: "dev", subject }, authorization: { allowed: true, role: "user", reason: "test", matchedGroups: [] } };
        next();
    };
    const app = express();
    app.use(express.json());
    app.use("/api/v1", createApiRouter({ runtime, requireAuth }));
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    try {
        const post = async (body, headers = {}) => {
            const response = await fetch(`${origin}/api/v1/sessions/wf-target/workflow/inputs`, {
                method: "POST",
                headers: { "content-type": "application/json", "x-test-user": "alice", ...headers },
                body: JSON.stringify(body),
            });
            return { status: response.status, body: await response.json() };
        };

        // 401 when unauthenticated.
        assert.equal((await post({ contract: "Deploy@1", payload: {}, operationId: "o-unauth" }, { "x-test-unauth": "1" })).status, 401);

        // Falsy payloads preserved (null, false, 0, ""), and forged sessionId in body cannot override path param.
        for (const payload of [null, false, 0, ""]) {
            const res = await post({ sessionId: "forged-other-id", contract: "Deploy@1", payload, operationId: `op-${String(payload)}` });
            assert.equal(res.status, 200);
            assert.equal(res.body.ok, true);
            assert.equal(res.body.result.workflowId, "wf-target");
            assert.equal(calls.at(-1)[0], "wf-target");
            assert.equal(calls.at(-1)[1].payload, payload);
        }

        // Error codes & exposed details.
        for (const [contract, status, code, checkDetails] of [
            ["InvalidSchema@1", 400, "INPUT_INVALID", (d) => Array.isArray(d) && d[0].path === "/x"],
            ["BadCmd@1", 400, "WORKFLOW_COMMAND_INVALID", null],
            ["BoundOnly@1", 409, "UNSUPPORTED_CONTRACT", (d) => Array.isArray(d?.receives) && d.receives[0] === "Deploy@1"],
            ["Ended@1", 409, "RUN_ENDED", null],
            ["Conflict@1", 409, "OPERATION_CONFLICT", null],
            ["Full@1", 429, "INBOX_FULL", (d) => d?.unconsumed === 20],
            ["Subtree@1", 403, "WORKFLOW_HUMAN_INPUT_DENIED", (d) => d?.controllingSessionId === "P"],
            ["Off@1", 501, "WORKFLOW_COMMANDS_UNAVAILABLE", null],
        ]) {
            const res = await post({ contract, payload: {}, operationId: `err-${contract}` });
            assert.equal(res.status, status, contract);
            assert.equal(res.body.error.code, code, contract);
            if (checkDetails) assert.ok(checkDetails(res.body.error.details), `${contract} details`);
        }

        // Both HTTP clients: HttpApiTransport & WebPilotSwarmManagementClient (and forged sessionId in input cannot override).
        const api = new ApiClient({ apiUrl: origin, fetchImpl: (url, init = {}) =>
            fetch(url, { ...init, headers: { ...init.headers, "x-test-user": "alice" } }) });
        const transport = new HttpApiTransport({ api });
        const viaTransport = await transport.sendWorkflowInput("wf-target", {
            sessionId: "forged", contract: "Deploy@1", payload: { ok: true }, operationId: "replay-1",
        });
        assert.equal(viaTransport.workflowId, "wf-target");
        assert.equal(viaTransport.replayed, true);

        const web = new WebPilotSwarmManagementClient({ api });
        const viaWeb = await web.sendWorkflowInput("wf-target", {
            sessionId: "forged", contract: "Deploy@1", payload: false, operationId: "web-1",
        });
        assert.equal(viaWeb.workflowId, "wf-target");
        assert.equal(calls.at(-1)[0], "wf-target");
        assert.equal(calls.at(-1)[1].payload, false);

        await assert.rejects(web.sendWorkflowInput("wf-target", { contract: "Subtree@1", payload: {}, operationId: "web-2" }),
            (err) => err.code === "WORKFLOW_HUMAN_INPUT_DENIED" && err.status === 403 && err.details?.controllingSessionId === "P");
        await assert.rejects(web.sendWorkflowInput("wf-target", { contract: "Deploy@1", payload: {}, operationId: "web-3" }, { originatingSessionId: "agent-9" }),
            (err) => err.code === "FORBIDDEN" && err.status === 403);
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
});
