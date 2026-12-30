// Runs the made-up deployment as real processes (worker and web portal) against PostgreSQL, and acts and observes only from
// outside: people through the web API, the model through the tools a session offers it, tool servers through what reached
// them. Needs a built checkout and ACCEPTANCE_DATABASE_URL, an empty PostgreSQL database.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startScriptedModel } from "../../helpers/scripted-model.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url)), DATABASE_URL = process.env.ACCEPTANCE_DATABASE_URL;
const SDK = path.dirname(path.dirname(fileURLToPath(import.meta.resolve("pilotswarm-sdk"))));
const SERVE = process.env.ACCEPTANCE_PORTAL ?? path.join(SDK, "../app/web/bin/serve.js");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "identities-"));
const roles = {};
const turns = [];
export const wireCalls = [];
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const mark = () => randomUUID().slice(0, 8);
let model, wire, api;

export async function until(what, read, ms = 60_000) {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(250)) { const value = await read(); if (value) return value; }
    assert.fail(`${what}: not seen within ${ms / 1000} s\n${Object.values(roles).map((r) => r.log.slice(-1500)).join("\n")}`);
}

// "DO:<tool>:<base64 arguments>" makes the model call that tool once; it then ends the turn.
function respond(body, position) {
    const nonce = /NONCE:([\w-]+)/.exec(position.lastUserText)?.[1], call = /DO:([\w-]+):([\w+/=-]*)/.exec(position.lastUserText);
    turns.push({ nonce, model: body.model, tools: body.tools.map((t) => t.function.name), results: position.toolResults });
    return call && position.step === 0 ? { tools: [{ name: call[1], args: JSON.parse(Buffer.from(call[2], "base64").toString() || "{}") }] } : { content: "done" };
}
export const modelTurns = (nonce) => turns.filter((turn) => turn.nonce === nonce);

/** The HTTP MCP server "wire": two methods; every request is recorded. */
function startWire() {
    const tools = ["lookup", "publish"].map((name) => ({ name, description: name, inputSchema: { type: "object", properties: {} } }));
    const server = http.createServer(async (req, res) => {
        let text = ""; for await (const part of req) text += part;
        const m = text ? JSON.parse(text) : {};
        if (req.method !== "POST") return res.writeHead(405).end();
        if (m.method === "tools/call") wireCalls.push({ tool: m.params.name, key: req.headers["x-house-key"] });
        if (m.id === undefined) return res.writeHead(202).end();
        const result = { initialize: { protocolVersion: m.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "wire", version: "1" } }, "tools/list": { tools },
            "tools/call": { content: [{ type: "text", text: `WIRE ${m.params?.name}` }] } }[m.method] ?? {};
        return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
    });
    return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

function run(name, args, env) {
    const child = spawn(process.execPath, args, { env: { PATH: process.env.PATH, HOME: work, DATABASE_URL, PS_MODEL_PROVIDERS_PATH: `${work}/models.json`, PLUGIN_DIRS: `${work}/plugin`, ARTIFACT_DIR: `${work}/artifacts`,
        SESSION_STATE_DIR: `${work}/session-state`, DEPLOYMENT_SECRET: "not-for-tool-servers", ...env }, stdio: ["ignore", "pipe", "pipe"] });
    const role = roles[name] = { child, log: "", exit: null };
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (part) => { role.log += part; });
    role.stopped = new Promise((resolve) => child.on("exit", (code) => { role.exit = code ?? -1; resolve(code); }));
    return role;
}
export async function stop(...names) { await Promise.all(names.map((name) => { const role = roles[name]; if (role?.exit === null) role.child.kill("SIGTERM"); return role?.stopped; })); }

/** Starts only the worker with a faulty deployment; answers with its log once it stopped. */
export async function startFaultyWorker(DEPLOYMENT) {
    const role = run("faulty", [`${HERE}/worker.mjs`], { DEPLOYMENT });
    const timer = setTimeout(() => role.child.kill("SIGKILL"), 60_000); await role.stopped; clearTimeout(timer);
    return { exit: role.exit, log: role.log };
}

/** The tool servers of the deployment: one STDIO, one HTTP. */
function writeServers(DEPLOYMENT) {
    const contexts = { tools: ["*"], default: true, identityContexts: DEPLOYMENT === "without-robot" ? ["house", "amber"] : ["house", "robot", "amber"], identityContextsVersion: 2 };
    fs.writeFileSync(`${work}/plugin/.mcp.json`, JSON.stringify({ desk: { type: "stdio", command: process.execPath, args: [`${HERE}/desk.mjs`], ...contexts },
        wire: { type: "http", url: `http://127.0.0.1:${wire.address().port}/`, headers: { "x-house-key": "house" }, ...contexts } }));
}

export async function start(DEPLOYMENT) {
    await stop("portal", "worker");
    writeServers(DEPLOYMENT);
    const port = await new Promise((resolve) => { const s = http.createServer().listen(0, "127.0.0.1", () => { const { port: p } = s.address(); s.close(() => resolve(p)); }); });
    const worker = run("worker", [`${HERE}/worker.mjs`], { DEPLOYMENT });
    await until("the worker", () => worker.log.includes("WORKER READY") || (worker.exit !== null && assert.fail(worker.log.slice(-3000))), 120_000);
    run("portal", ["--import", `${HERE}/deployment.mjs`, SERVE, "--workers", "0", "--port", String(port)],
        { DEPLOYMENT, PORTAL_AUTH_PROVIDER: "dev", PORTAL_AUTH_DEV_ALLOW: "true", PORTAL_HOST: "127.0.0.1", AUTHZ_ENFORCE_OWNERSHIP: "true" });
    api = `http://127.0.0.1:${port}/api/v1`;
    await until("the portal", () => fetch(`http://127.0.0.1:${port}/api/health`).then((r) => r.ok, () => false), 90_000);
    for (const user of ["alice", "bob"]) await ok(user, "GET", "/sessions");
}

export async function setUp() {
    assert.ok(DATABASE_URL, "ACCEPTANCE_DATABASE_URL must name an empty PostgreSQL database");
    model = await startScriptedModel({ respond });
    wire = await startWire();
    for (const dir of ["plugin/agents", "artifacts", "session-state"]) fs.mkdirSync(`${work}/${dir}`, { recursive: true });
    const write = (file, value) => fs.writeFileSync(`${work}/${file}`, typeof value === "string" ? value : JSON.stringify(value));
    write("models.json", { providers: [{ id: "scripted-type", type: "openai", baseUrl: model.baseUrl, models: [{ name: "scripted", description: "Scripted." }, { name: "other", description: "Another." }] }] });
    write("plugin/plugin.json", { name: "house", version: "1.0.0" });
    write("plugin/agents/default.agent.md", "---\nname: default\nschemaVersion: 2\nversion: 1.0.0\ndescription: Base.\ninheritDefaultMcpServers: true\ntools: [as_caller, as_house, switched_off]\n---\nYou answer questions.\n");
    // butler depends on a tool that House cannot see.
    write("plugin/agents/butler.agent.md", "---\nname: butler\nschemaVersion: 2\nversion: 1.0.0\ndescription: Needs as_house.\ntools: [as_house]\n---\nYou keep the house.\n");
    execFileSync(process.execPath, [path.join(SDK, "dist/store-cli.js"), "init"], { env: { PATH: process.env.PATH, DATABASE_URL }, stdio: ["ignore", "ignore", "inherit"] });
    const sdk = await import("pilotswarm-sdk"), catalog = await sdk.PgSessionCatalog.create(DATABASE_URL, sdk.resolveStorageConfig({ env: { DATABASE_URL } }).runtime.cmsSchema);
    await catalog.providers.createProvider({ name: "scripted", typeId: "scripted-type", class: "shared", secretRef: { apiKey: "synthetic" } }, null, true);
    await catalog.providers.setClusterDefault({ provider: "scripted", model: "scripted:scripted", reasoning: null, context: null }, true);
    await catalog.close?.();
}
export async function tearDown() { await stop("portal", "worker"); await model?.close(); wire?.closeAllConnections(); wire?.close(); fs.rmSync(work, { recursive: true, force: true }); }

export async function call(user, method, route, body) {
    const response = await fetch(api + route, { method, headers: { authorization: `Bearer dev:${user}`, "content-type": "application/json" }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
    const text = await response.text();
    let json; try { json = JSON.parse(text); } catch { json = null; }
    return { status: response.status, value: json?.result ?? json, code: json?.code ?? json?.error?.code ?? null, text };
}
export async function ok(user, method, route, body) {
    const answer = await call(user, method, route, body);
    assert.ok(answer.status < 300, `${user} ${method} ${route}: ${answer.status} ${answer.text.slice(0, 400)}`);
    return answer.value;
}
export async function refused(user, method, route, body) {
    const answer = await call(user, method, route, body);
    assert.ok(answer.status >= 400 && answer.status < 500, `${user} ${method} ${route} was not refused: ${answer.status} ${answer.text.slice(0, 300)}`);
    return answer;
}
export const create = async (user, identity) => (identity === undefined ? await ok(user, "POST", "/sessions", {}) : await ok(user, "POST", "/sessions/with-identity", { identity })).sessionId;
export const session = (id, user = "alice") => ok(user, "GET", `/sessions/${id}`);
export async function send(user, id, words) {
    const nonce = mark();
    await ok(user, "POST", `/sessions/${id}/messages`, { prompt: `${words} NONCE:${nonce}` });
    return nonce;
}
export const offered = async (user, id) => { const nonce = await send(user, id, "Hello."); return (await until("a model turn", () => modelTurns(nonce)[0])).tools; };
export const callPrompt = (tool, args = {}) => `DO:${tool}:${Buffer.from(JSON.stringify(args)).toString("base64")}`;
/** The session's model calls a tool; answers with what the model got back. */
export const use = async (user, id, tool, args) => { const nonce = await send(user, id, callPrompt(tool, args)); return until(`a result of ${tool}`, () => modelTurns(nonce).find((turn) => turn.results.length)?.results.at(-1)); };
