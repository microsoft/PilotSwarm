/**
 * START-ID T7 against the real pre-change portal server (main f7efdc10a, OLD_ROUTER_TREE staged on the gate pod): its
 * startServer with its own runtime and dispatcher, not a counting stub. The writer below the runtime (its host
 * transport's create methods) records every create. A named create is refused by the old server with no write, on REST
 * (404 unknown route) and on /api/rpc (400 Unsupported portal RPC method); the new senders answer 503 after exactly one
 * request; omission still creates through the ordinary route. Skipped where no old tree is staged.
 *
 * Run: OLD_ROUTER_TREE=<tree> node --test test/unit/old-server-named-create.test.mjs
 */
import test, { before, after, mock } from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { WebPilotSwarmClient } from "../../dist/web/web-client.js";
import { WebPilotSwarmManagementClient } from "../../dist/web/web-management-client.js";
import { HttpApiTransport } from "../../api/src/http-api-transport.js";

const tree = process.env.OLD_ROUTER_TREE;
const skip = tree ? false : "OLD_ROUTER_TREE is not staged here";
const writes = [];
let server;
let base;

before(async () => {
    if (!tree) return;
    for (const key of Object.keys(process.env)) {
        if (/^(PORTAL_|AUTHZ_|SESSIONS_|TLS_|PLUGIN_|PILOTSWARM_|KUBERNETES_)/.test(key)) delete process.env[key];
    }
    Object.assign(process.env, { PORTAL_MODE: "local", WORKERS: "0", DATABASE_URL: "sqlite::memory:", PORTAL_AUTH_PROVIDER: "none" });
    const web = pathToFileURL(`${tree}/packages/app/web/`);
    const { PortalRuntime } = await import(new URL("runtime.js", web));
    mock.method(PortalRuntime.prototype, "start", async function () { this.started = true; });
    mock.method(PortalRuntime.prototype, "stop", async () => {});
    const { NodeSdkTransport } = await import(pathToFileURL(`${tree}/packages/app/host/src/node-sdk-transport.js`));
    for (const name of ["createSession", "createSessionForAgent", "createSessionForWorkflow"]) {
        mock.method(NodeSdkTransport.prototype, name, async (...args) => { writes.push([name, ...args]); return { sessionId: `old-${writes.length}` }; });
    }
    const { startServer } = await import(new URL("server.js", web));
    server = await startServer({ port: 0, host: "127.0.0.1" });
    base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { if (server) await new Promise((resolve) => server.close(resolve)); });

const post = async (path, text) => {
    const res = await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: text });
    return { status: res.status, body: await res.json().catch(() => null) };
};

test("the old server refuses every named create with no write: REST 404, /api/rpc 400", { skip }, async () => {
    writes.length = 0;
    for (const path of ["/api/v1/sessions/with-identity", "/api/v1/sessions/for-agent/with-identity", "/api/v1/sessions/for-workflow/with-identity"]) {
        const got = await post(path, '{"identity":"as-me","agentName":"reader","ref":"pkg/wf"}');
        assert.equal(got.status, 404, `${path}: ${JSON.stringify(got.body)}`);
    }
    for (const method of ["createSessionWithIdentity", "createSessionForAgentWithIdentity", "createSessionForWorkflowWithIdentity"]) {
        const got = await post("/api/rpc", JSON.stringify({ method, params: { identity: "as-me", agentName: "reader", ref: "pkg/wf" } }));
        assert.equal(got.status, 400, `${method}: ${JSON.stringify(got.body)}`);
        assert.match(JSON.stringify(got.body), /Unsupported portal RPC method/);
    }
    assert.deepEqual(writes, [], "nothing reached the writer");
});

test("the new senders against the old server: 503 after one refused request; omission creates once through the ordinary route", { skip }, async () => {
    const senders = [
        ["web client createSession", (o) => new WebPilotSwarmClient({ apiUrl: base }).createSession(o)],
        ["web client createSessionForAgent", (o) => new WebPilotSwarmClient({ apiUrl: base }).createSessionForAgent("reader", o)],
        ["web management client createSessionForWorkflow", (o) => new WebPilotSwarmManagementClient({ apiUrl: base }).createSessionForWorkflow("pkg/wf", o)],
        ["portal transport createSession", (o) => new HttpApiTransport({ apiUrl: base }).createSession(o)],
        ["portal transport createSessionForAgent", (o) => new HttpApiTransport({ apiUrl: base }).createSessionForAgent("reader", o)],
        ["portal transport createSessionForWorkflow", (o) => new HttpApiTransport({ apiUrl: base }).createSessionForWorkflow("pkg/wf", o)],
    ];
    for (const [label, send] of senders) {
        writes.length = 0;
        let error = null;
        try { await send({ identity: "as-me" }); } catch (e) { error = e; }
        assert.equal(error?.code, "IDENTITY_BIND_CHECK_UNAVAILABLE", `${label}: ${error?.message}`);
        assert.equal(error?.status, 503, label);
        assert.doesNotMatch(JSON.stringify({ message: error?.message, ...error }), /old-\d/, `${label}: no reference`);
        assert.deepEqual(writes, [], `${label}: nothing written`);
        await send({});
        assert.equal(writes.length, 1, `${label}: omission is one ordinary create`);
        assert.equal(Object.hasOwn(writes[0].at(-1) ?? {}, "identity"), false);
    }
});
