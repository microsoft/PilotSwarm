/**
 * The suite's real-model step (vitest.suite.config.js, test/helpers/model-gateway.mjs): which files run in it, and what
 * the gateway does with a request. The provider here is a local server, so a refusal can be made on purpose.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ModelProviderRegistry } from "../../dist/model-providers.js";
import modelAccessSetup from "../helpers/model-access.global.mjs";
import {
    behindGateway, catalogBehindGateway, createTokenQueue, startModelGateway, TELL_WHEN_SENT, UNLISTED_DECISION_URL, UNLISTED_FILE,
} from "../helpers/model-gateway.mjs";
import { withRealModelRecorder } from "../helpers/real-model-recorder.mjs";
import suite, { REAL_MODEL_WORKERS, realModelFiles } from "../../vitest.suite.config.js";
import base from "../../vitest.config.js";

const sdk = fileURLToPath(new URL("../../", import.meta.url));
const REFUSAL = { error: { message: "exceeded token rate limit", type: "too_many_requests", code: "rate_limit_exceeded" } };

/** A local provider that answers each request with `answer(count, res)`, and a gateway in front of it. */
async function withGateway(t, answer, { forward = true, createQueue } = {}) {
    const seen = [];
    const headersSeen = [];
    const provider = createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: Buffer.concat(chunks).toString() });
        headersSeen.push(Object.keys(req.headers));
        const reply = answer(seen.length, res);
        if (!reply) return;
        const { status = 200, headers = {}, body } = reply;
        res.writeHead(status, headers);
        res.end(typeof body === "string" ? body : JSON.stringify(body));
    });
    await new Promise(resolve => provider.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${provider.address().port}`;
    const upstreams = { 0: `${origin}/openai/v1`, copilot: origin, "copilot-chat": origin };
    const gateway = await startModelGateway({ upstreams, forward, ...(createQueue ? { createQueue } : {}) });
    t.after(async () => { await gateway.close(); provider.closeAllConnections(); provider.close(); });
    const post = (file, body = { model: "m", input: "hello" }, route = "0") => fetch(`${behindGateway(gateway.url, file, route, upstreams[route])}/responses?x=1`, {
        method: "POST", headers: { authorization: "Bearer k" }, body: JSON.stringify(body),
    });
    const report = async file => (await fetch(`${gateway.url}/report/${file}`)).json();
    const refusals = async file => (await report(file)).refusals;
    return { seen, headersSeen, post, report, refusals, gateway, origin };
}

const until = async (check) => {
    for (let i = 0; i < 400; i++) {
        const value = await check();
        if (value) return value;
        await new Promise(resolve => setTimeout(resolve, 5));
    }
    throw new Error("not reached in 2 seconds");
};

test("every listed file exists once, and the two steps cover the suite without overlap", () => {
    assert.equal(new Set(realModelFiles).size, realModelFiles.length, "no duplicate");
    for (const file of realModelFiles) assert.ok(existsSync(`${sdk}${file}`), `${file} exists`);
    const all = readdirSync(`${sdk}test/local`, { recursive: true }).filter(file => file.endsWith(".test.js"));
    assert.ok(realModelFiles.length < all.length / 2, "most files need no real model");
    for (const file of all.filter(name => /real-model\.test\.js$/.test(name))) {
        assert.ok(realModelFiles.includes(`test/local/${file.replaceAll("\\", "/")}`), `${file} is in test/real-model-files.json`);
    }
    for (const file of all.filter(name => readFileSync(`${sdk}test/local/${name}`, "utf8").includes("PILOTSWARM_LIVE_MODEL_TESTS"))) {
        assert.ok(realModelFiles.includes(`test/local/${file.replaceAll("\\", "/")}`), `the opt-in live file ${file} is in test/real-model-files.json`);
    }

    const [local, real] = suite.test.projects.map(project => project.test);
    assert.deepEqual(local.include, base.test.include);
    assert.deepEqual(local.exclude, realModelFiles);
    assert.deepEqual(real.include, realModelFiles);
    assert.ok(real.sequence.groupOrder > local.sequence.groupOrder, "the real-model step runs after the other files");
    assert.equal(local.maxWorkers, base.test.maxWorkers, "the other files keep their parallelism");
    assert.ok(real.maxWorkers <= REAL_MODEL_WORKERS);
    for (const project of [local, real]) {
        assert.equal(project.testTimeout, base.test.testTimeout);
        assert.equal(project.retry, undefined, "no retry");
    }
});

test("the runner uses the two steps", () => {
    const runner = readFileSync(fileURLToPath(new URL("../../../../scripts/run-tests.sh", import.meta.url)), "utf8");
    assert.equal(runner.match(/run_sdk_vitest_and_summarize (?!\(\))[^\n]*/g).filter(call => !call.includes("SDK_SUITE_CONFIG")).length, 0);
    assert.match(runner, /SDK_SUITE_CONFIG=\(--config vitest\.suite\.config\.js\)/);
});

test("a file outside the list gets an error that names the rule, and the provider sees nothing", async t => {
    const { seen, post, refusals } = await withGateway(t, () => ({ body: {} }), { forward: false });
    for (const route of ["0", "copilot"]) {
        const response = await post("some-file", undefined, route);
        assert.equal(response.status, 400);
        assert.equal((await response.json()).error.message, UNLISTED_FILE);
        assert.equal(seen.length, 0);
        assert.deepEqual(await refusals("some-file"), [{ status: null, message: UNLISTED_FILE }], `route ${route}`);
    }
});

test("a request that uses no model passes in both steps, and its error is no refusal", async t => {
    const { seen, refusals, gateway, origin } = await withGateway(t, () => ({ status: 403, body: {} }), { forward: false });
    assert.equal((await fetch(`${behindGateway(gateway.url, "a", "copilot", origin)}/models`)).status, 403);
    assert.deepEqual(seen.map(({ method, url }) => `${method} ${url}`), ["GET /models"]);
    assert.deepEqual(await refusals("a"), []);
});

test("a request without the name of its file goes to GitHub Copilot, but not a model request; a bad address ends only itself", async t => {
    const { seen, gateway } = await withGateway(t, () => ({ body: { ok: true } }), { forward: false });
    const post = path => fetch(`${gateway.url}${path}`, { method: "POST", body: "{}" });
    assert.equal((await post("/mcp/readonly")).status, 200, "the tool server of the Copilot runtime");
    for (const path of ["/responses", "/m/a/no-such-route/responses"]) assert.equal((await post(path)).status, 400, path);
    assert.deepEqual(seen.map(({ url }) => url), ["/mcp/readonly"]);
});

test("a request passes unchanged, and an answer is not a refusal", async t => {
    const { seen, post, refusals } = await withGateway(t, () => ({ body: { output: "hi" } }));
    assert.deepEqual(await (await post("a")).json(), { output: "hi" });
    assert.deepEqual(seen, [{ method: "POST", url: "/openai/v1/responses?x=1", auth: "Bearer k", body: JSON.stringify({ model: "m", input: "hello" }) }]);
    assert.deepEqual(await refusals("a"), []);
});

test("a refusal is recorded for its file once, with the provider's reason, and the request is not sent again", async t => {
    const { seen, post, refusals } = await withGateway(t, () => ({ status: 429, body: REFUSAL }));
    assert.equal(await (await post("a")).text(), JSON.stringify(REFUSAL));
    assert.equal(seen.length, 1);
    assert.deepEqual(await refusals("b"), [], "another file has none");
    assert.deepEqual(await refusals("a"), [{ status: 429, message: "exceeded token rate limit" }]);
    assert.deepEqual(await refusals("a"), [], "read once");
});

for (const route of ["0", "copilot"]) {
    test(`a refusal stays recorded when the next request succeeds (route ${route})`, async t => {
        const { post, refusals } = await withGateway(t, count => (count === 1 ? { status: 429, body: REFUSAL } : { body: { output: "hi" } }));
        await (await post("a", undefined, route)).text();
        assert.equal((await post("a", undefined, route)).status, 200);
        assert.deepEqual(await refusals("a"), [{ status: 429, message: "exceeded token rate limit" }]);
    });
}

test("a refusal counts when its status arrives, also when the rest never does", async t => {
    let refused;
    const { post, refusals } = await withGateway(t, (count, res) => {
        if (count > 1) return { body: { output: "hi" } };
        refused = res;
        res.writeHead(429, { "content-type": "application/json" });
        res.write('{"error":');
        return null;
    });
    const response = await post("a");
    assert.equal(response.status, 429);
    refused.destroy();
    await assert.rejects(response.text());
    assert.equal((await post("a")).status, 200);
    assert.deepEqual(await refusals("a"), [{ status: 429, message: "the provider gave no reason" }]);
});

test("a refusal inside a stream that began with status 200 counts when its event arrives", async t => {
    const event = `event: error\ndata: ${JSON.stringify(REFUSAL)}\n\n`;
    const { post, refusals } = await withGateway(t, (_count, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        // In two parts, with much text after it, and without an end.
        res.write(event.slice(0, 40));
        setTimeout(() => res.write(`${event.slice(40)}data: ${"x".repeat(20_000)}\n\n`), 20);
        return null;
    });
    const response = await post("a");
    const found = await until(async () => { const list = await refusals("a"); return list.length ? list : null; });
    assert.deepEqual(found, [{ status: 200, message: "exceeded token rate limit" }]);
    await response.body.cancel();
});

/** Refusals as the providers write them into a stream, and in a whole answer. */
const STREAMED_REFUSALS = {
    "Anthropic rate limit": 'event: error\ndata: {"type":"error","error":{"type":"rate_limit_error","message":"no"}}\n\n',
    "Anthropic overload": 'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"no"}}\n\n',
    "OpenAI Chat Completions, with spaces": 'data: { "error" : { "code" : "rate_limit_exceeded", "message" : "no" } }\n\n',
    "OpenAI Responses, failed response": 'event: response.failed\ndata: {"type":"response.failed","response":{"status":"failed","error":{"code":"rate_limit_exceeded","message":"no"}}}\n\n',
    "OpenAI Responses, error event": 'event: error\ndata: {"type":"error","code":"server_is_overloaded","message":"no"}\n\n',
    "Azure, a number as the code": 'data: {"error":{"code":"429","message":"no"}}\n\n',
    "lines that end in CR LF, data in two lines": 'event: error\r\ndata: {"type":"error",\r\ndata: "error":{"type":"insufficient_quota","message":"no"}}\r\n\r\n',
    "lines that end in CR": 'data: {"type":"response.in_progress"}\r\rdata: {"error":{"code":"rate_limit_exceeded","message":"no"}}\r\r',
    "no blank line at the end": 'data: {"error":{"code":"insufficient_quota","message":"no"}}',
};
const JSON_REFUSALS = {
    "in one line": '{"status":"failed","error":{"code":"rate_limit_exceeded","message":"no"}}',
    "with blank lines": '{\n\n"error":{"code":"rate_limit_exceeded","message":"no"}\r\n\r\n}',
    "after a byte order mark": '\uFEFF{"error":{"code":"rate_limit_exceeded","message":"no"}}',
};
for (const [name, text] of Object.entries(STREAMED_REFUSALS)) {
    test(`a refusal inside an answer with status 200 stays recorded when the next request succeeds: ${name}`, async t => {
        const { post, refusals } = await withGateway(t, (count, res) => {
            if (count > 1) return { headers: { "content-type": "text/event-stream" }, body: 'data: {"type":"response.completed","response":{"error":null}}\n\n' };
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write(`data: {"type":"response.created"}\n\n${text.slice(0, 30)}`);
            setTimeout(() => res.end(text.slice(30)), 20);
            return null;
        });
        await (await post("a")).text();
        await (await post("a")).text();
        assert.deepEqual(await refusals("a"), [{ status: 200, message: "no" }]);
    });
}
for (const [name, text] of Object.entries(JSON_REFUSALS)) {
    test(`a refusal in a whole JSON answer with status 200 stays recorded when the next request succeeds: ${name}`, async t => {
        const { post, refusals } = await withGateway(t, count => ({ headers: { "content-type": "application/json" }, body: count === 1 ? text : { output: "hi" } }));
        const answer = Buffer.from(await (await post("a")).arrayBuffer());
        assert.equal(answer.toString(), text, "the client gets every byte");
        await (await post("a")).text();
        assert.deepEqual(await refusals("a"), [{ status: 200, message: "no" }]);
    });
}

test("a refusal counts while its stream is open, with each end of a line and after a byte order mark, also in several chunks", async t => {
    for (const [end, chunks] of Object.entries({
        CR: ['data: {"type":"response.created"}\r\rdata: {"error":{"code":"rate_limit_exceeded","message":"no"}}\r\r'],
        "CR LF, split": ['data: {"type":"response.created"}\r', '\n\r', '\ndata: {"type":"error",\r', '\ndata: "error":{"type":"rate_limit_error","message":"no"}}\r', "\n\r", "\n"],
        "a byte order mark": ['\uFEFFdata: {"error":{"code":"rate_limit_exceeded","message":"no"}}\n\n'],
        "a byte order mark, split": [Buffer.from([0xef]), Buffer.from([0xbb, 0xbf]), 'data: {"error":{"code":"rate_limit_exceeded","message":"no"}}\n\n'],
    })) {
        const { post, refusals } = await withGateway(t, (count, res) => {
            if (count > 1) return { headers: { "content-type": "text/event-stream" }, body: 'data: {"type":"response.completed"}\n\n' };
            res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
            // The provider keeps this answer open.
            (async () => { for (const chunk of chunks) { res.write(chunk); await new Promise(resolve => setTimeout(resolve, 10)); } })();
            return null;
        });
        const open = await post("a");
        const found = await until(async () => { const list = await refusals("a"); return list.length ? list : null; });
        assert.deepEqual(found, [{ status: 200, message: "no" }], end);
        await (await post("a")).text();
        await open.body.cancel();
        assert.deepEqual(await refusals("a"), [], `${end}: once`);
    }
});

test("an error that is no refusal, and text that quotes a refusal, are not refusals", async t => {
    const quoted = JSON.stringify(REFUSAL);
    const { post, refusals } = await withGateway(t, () => ({ headers: { "content-type": "text/event-stream" }, body: [
        { delta: quoted },
        { type: "response.output_text.delta", delta: `event: error\ndata: ${quoted}\n\n` },
        { choices: [{ delta: { tool_calls: [{ function: { arguments: quoted } }] } }] },
        { type: "response.completed", response: { error: null, output: [{ content: [{ text: quoted }] }] } },
        { type: "error", error: { type: "invalid_request_error", message: "rate_limit_exceeded is not a field" } },
        "[DONE]",
    ].map(event => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`).join("") }));
    await (await post("a")).text();
    assert.deepEqual(await refusals("a"), []);
});

test("only the request that a live test sends without the integration id may be refused", async t => {
    const NOT_OFFERED = { error: { message: 'The requested model is not available for integrator "x".' } };
    let status = 403;
    const { gateway, origin, refusals } = await withGateway(t, () => ({ status, body: NOT_OFFERED }));
    /** Reads the whole answer, so the gateway has seen it too, and then the file's first report. */
    const refusedFor = async (file, route, id) => {
        const upstream = route === "0" ? `${origin}/openai/v1` : origin;
        const response = await fetch(`${behindGateway(gateway.url, file, route, upstream)}/chat/completions`, {
            method: "POST", headers: id ? { "copilot-integration-id": id } : {}, body: "{}",
        });
        await response.text();
        return (await refusals(file)).map(refusal => refusal.status);
    };
    const chat = "copilot-chat-completions-live";
    const byId = "copilot-integration-id-live";
    const before = process.env.PILOTSWARM_COPILOT_INTEGRATION_ID;
    t.after(() => {
        if (before === undefined) delete process.env.PILOTSWARM_COPILOT_INTEGRATION_ID;
        else process.env.PILOTSWARM_COPILOT_INTEGRATION_ID = before;
    });
    // Only copilot-integration-id-live reads the variable. The other file always sends the CLI's id.
    for (const override of [undefined, "custom-id"]) {
        if (override) process.env.PILOTSWARM_COPILOT_INTEGRATION_ID = override;
        else delete process.env.PILOTSWARM_COPILOT_INTEGRATION_ID;
        const usual = override ?? "copilot-developer-cli";
        const name = `with the variable ${override}`;
        status = 403;
        assert.deepEqual(await refusedFor(chat, "copilot-chat"), [], `the request that the test wants refused, ${name}`);
        assert.deepEqual(await refusedFor(byId, "copilot", "copilot-sdk"), [], name);
        assert.deepEqual(await refusedFor(chat, "copilot-chat", "copilot-developer-cli"), [403], `its request with the id, ${name}`);
        assert.deepEqual(await refusedFor(byId, "copilot", usual), [403], `its request with the id, ${name}`);
        assert.deepEqual(await refusedFor(chat, "0"), [403], "another provider");
        assert.deepEqual(await refusedFor(chat, "copilot"), [403], "the route of the other file");
        assert.deepEqual(await refusedFor(byId, "copilot-chat", "copilot-sdk"), [403], "the route of the other file");
        assert.deepEqual(await refusedFor("live-plane", "copilot"), [403], "another file");
        status = 429;
        assert.deepEqual(await refusedFor(chat, "copilot-chat"), [429], "a rate limit with the same text");
    }

    // A refusal of the request with the id stays recorded when a later one succeeds.
    const later = await withGateway(t, count => (count === 1 ? { status: 403, body: NOT_OFFERED } : { body: {} }));
    for (let i = 0; i < 2; i++) {
        await (await fetch(`${behindGateway(later.gateway.url, chat, "copilot-chat", later.origin)}/chat/completions`, {
            method: "POST", headers: { "copilot-integration-id": "copilot-developer-cli" }, body: "{}",
        })).text();
    }
    assert.deepEqual((await later.refusals(chat)).map(refusal => refusal.status), [403]);
});

test("each provider of a catalog still loads and gets its requests at its own address", async t => {
    const { seen, origin } = await withGateway(t, () => ({ status: 429, body: REFUSAL }));
    const provider = (id, type, baseUrl) => ({ id, type, baseUrl, apiKey: "k", models: ["demo"] });
    const catalog = { providers: [
        provider("root", "azure", `${origin}/openai`),
        provider("deployed", "azure", `${origin}/openai/deployments/demo?tier=a`),
        provider("plain", "openai", `${origin}/openai/v1`),
        { id: "judge", type: "typesafe", baseUrl: "https://decisions.example/v1", apiKey: "k", decisionModels: [{ name: "one" }] },
        { id: "github-copilot", type: "github", models: ["demo"] },
    ] };
    const upstreams = Object.fromEntries(catalog.providers.map((entry, index) => [index, entry.baseUrl ?? null]));
    const own = await startModelGateway({ upstreams, forward: true });
    t.after(() => own.close());
    const before = new ModelProviderRegistry(catalog);
    const behind = new ModelProviderRegistry(catalogBehindGateway(catalog, { url: own.url, file: "a", forward: true }));
    const expected = {
        root: "/openai/deployments/demo/chat/completions",
        deployed: "/openai/deployments/demo/chat/completions?tier=a",
        plain: "/openai/v1/chat/completions",
    };
    for (const [id, path] of Object.entries(expected)) {
        seen.length = 0;
        for (const registry of [before, behind]) {
            const url = new URL(registry.resolve(`${id}:demo`).sdkProvider.baseUrl);
            url.pathname += "/chat/completions";
            await (await fetch(url, { method: "POST", body: "{}" })).text();
        }
        assert.deepEqual(seen.map(({ url }) => url), [path, path], `${id}: directly and through the gateway`);
        const { refusals } = await (await fetch(`${own.url}/report/a`)).json();
        assert.deepEqual(refusals.map(({ status }) => status), [429], `${id}: the gateway knows it as a model request`);
    }
    assert.equal(before.resolve("deployed:demo").sdkProvider.baseUrl.match(/deployments/g).length, 1);
    assert.deepEqual(catalogBehindGateway(catalog, { url: own.url, file: "a", forward: true }).providers.slice(3), catalog.providers.slice(3));

    const first = catalogBehindGateway(catalog, { url: own.url, file: "a", forward: false });
    assert.equal(first.providers[3].baseUrl, UNLISTED_DECISION_URL, "a decision provider is out of reach outside the real-model step");
    assert.ok(new ModelProviderRegistry(first).resolve("plain:demo"));
});

test("the setup stops when the configured catalog cannot be read", async () => {
    const project = path => ({ config: { root: sdk, env: { PS_MODEL_PROVIDERS_PATH: path, PS_TEST_REAL_MODEL_STEP: "0" } }, provide: () => assert.fail("no gateway") });
    await assert.rejects(modelAccessSetup(project("test/no-such-catalog.json")), /cannot be read .*no-such-catalog\.json/);
    await assert.rejects(modelAccessSetup(project("README.md")), /cannot be read .*README\.md/);
});

/** The headers of a provider whose 300,000 tokens come back evenly in a minute. `reset: null` leaves the seconds out. */
const headers = (remaining, reset = Math.floor((300_000 - remaining) / 5_000)) => ({
    "x-ratelimit-limit-tokens": "300000", "x-ratelimit-remaining-tokens": String(remaining), ...(reset === null ? {} : { "x-ratelimit-reset-tokens": String(reset) }),
});
/** The same without the seconds until all tokens are free. */
const balance = remaining => headers(remaining, null);

/** A queue with its own clock, and the order in which requests were sent or expired. */
function clockedQueue(opts) {
    const clock = { now: 0 };
    const queue = createTokenQueue({ now: () => clock.now, ...opts });
    const log = [];
    const enter = (name, tokens) => {
        const place = queue.enter(tokens);
        place.outcome.then(outcome => log.push(`${name} ${outcome}`));
        return place;
    };
    const at = async (ms) => { clock.now = ms; queue.tick(); await new Promise(resolve => setImmediate(resolve)); return log; };
    return { enter, at };
}

test("a request waits until the provider has room, and requests under way count", async () => {
    const { enter, at } = clockedQueue();
    const first = enter("first", 200_000);
    assert.deepEqual(await at(0), ["first sent"], "nothing is known yet");
    first.answered(headers(50_000));
    const second = enter("second", 40_000);
    enter("third", 40_000);
    assert.deepEqual(await at(1_000), ["first sent", "second sent"], "the second request is still under way");
    second.answered(headers(15_000));
    // 285,000 in 57 to 58 seconds: 4,914 in a second.
    assert.equal((await at(6_000)).length, 2, "15,000 and 24,569 are left");
    assert.deepEqual((await at(6_100)).slice(2), ["third sent"]);
});

test("a request goes only when its tokens are back, as the provider reported them", async () => {
    // Seen with a real provider: requests of a minute ago had brought back more than they had cost.
    const { enter, at } = clockedQueue();
    for (const [name, left] of [["a", 283_396], ["b", 279_736], ["c", 270_642]]) enter(name, 40_000).answered(headers(left));
    await at(55_000);
    enter("d", 35_000).answered(headers(6_939));
    enter("large", 60_953);
    assert.equal((await at(60_001)).length, 4, "the first three are a minute old, and that changes nothing");
    assert.equal((await at(65_800)).length, 4);
    assert.deepEqual((await at(65_900)).slice(4), ["large sent"], "10.9 seconds after the report");
});

test("a balance below nothing comes back too, and a request larger than the limit goes alone", async () => {
    const { enter, at } = clockedQueue();
    enter("first", 1).answered(headers(-10_516));
    enter("small", 1_000);
    assert.equal((await at(2_300)).length, 1);
    assert.equal((await at(2_400)).length, 2);
    const other = clockedQueue();
    other.enter("first", 1).answered(headers(150_000));
    const above = other.enter("above the limit", 900_000);
    other.enter("last", 1);
    assert.equal((await other.at(30_900)).length, 1);
    assert.deepEqual((await other.at(31_100)).slice(1), ["above the limit sent"], "when the whole limit is free");
    above.answered();
    // Half of the limit in 30 to 31 seconds: the whole limit in 62.
    assert.equal((await other.at(93_000)).length, 2);
    assert.deepEqual((await other.at(93_200)).slice(2), ["last sent"], "62 seconds after its answer");
});

test("the seconds until all tokens are free can have the form of each provider", async () => {
    /** After how many seconds a request goes, after a report of 50,000 left with this header at 1,000,000 ms. */
    const wait = async (extra, tokens = 100_000) => {
        const { enter, at } = clockedQueue();
        await at(1_000_000);
        enter("first", 1).answered({ ...balance(50_000), ...extra });
        enter("next", tokens);
        for (let seconds = 1; seconds <= 150; seconds++) {
            const log = await at(1_000_000 + seconds * 1_000);
            if (log.length === 2) return log[1] === "next sent" ? seconds : `${log[1]} after ${seconds}`;
        }
        return null;
    };
    const reset = value => ({ "x-ratelimit-reset-tokens": value });
    for (const value of ["50", "50s", "0m50s", "50000ms", new Date(1_050_000).toISOString()]) assert.equal(await wait(reset(value)), 11, value);
    assert.equal(await wait(reset("6m0s")), 73, "a provider that needs six minutes: 693 tokens in a second");
    assert.equal(await wait(reset("6m0s"), 200_000), "next expired after 150", "154,000 are left then");
    assert.equal(await wait(reset("1")), 10, "never faster than the limit in a minute");
    for (const value of [undefined, "", "soon"]) assert.equal(await wait(reset(value)), 60, `without a number: ${value}`);

    const { enter, at } = clockedQueue();
    enter("first", 1).answered({ "anthropic-ratelimit-tokens-limit": "300000", "anthropic-ratelimit-tokens-remaining": "50000", "anthropic-ratelimit-tokens-reset": new Date(50_000).toISOString() });
    enter("next", 100_000);
    assert.equal((await at(10_100)).length, 1);
    assert.equal((await at(10_300)).length, 2, "Anthropic");
});

test("answers that arrive in the other order do not bring spent tokens back", async () => {
    const { enter, at } = clockedQueue();
    enter("warm", 1).answered(balance(300_000));
    const a = enter("a", 100_000);
    const b = enter("b", 100_000);
    enter("large", 150_000);
    enter("small", 10_000);
    await at(1_000);
    // The provider counted a, then b. The answer of b, with 100,000 left, arrives first.
    b.answered(balance(100_000));
    assert.equal((await at(1_001)).length, 3, "a has no answer yet");
    a.answered(balance(200_000));
    assert.deepEqual(await at(60_999), ["warm sent", "a sent", "b sent"], "100,000 are left, not 200,000");
    assert.deepEqual((await at(61_000)).slice(3), ["large sent", "small sent"], "the report of b is a minute old, so 200,000 are left");
});

test("a request whose answer has no headers stays off the budget until a later report or a minute passed", async () => {
    const { enter, at } = clockedQueue();
    enter("first", 1).answered(balance(50_000));
    enter("second", 40_000).answered({});
    enter("third", 40_000);
    assert.deepEqual(await at(59_999), ["first sent", "second sent"], "10,000 are left");
    assert.deepEqual(await at(60_000), ["first sent", "second sent", "third sent"]);

    const other = clockedQueue();
    other.enter("first", 1).answered(balance(50_000));
    other.enter("second", 20_000).answered({});
    // This request was sent after the second answer, so its report contains the second request.
    other.enter("third", 20_000).answered(balance(45_000));
    other.enter("fourth", 45_000);
    assert.deepEqual((await other.at(1)).slice(3), ["fourth sent"]);
});

test("a request without an answer stays off the budget until a minute after its connection closed", async () => {
    const { enter, at } = clockedQueue({ maxWaitMs: 300_000 });
    enter("first", 1).answered(headers(300_000));
    const open = enter("open", 60_000);
    enter("next", 250_000);
    assert.equal((await at(200_000)).length, 2, "no answer yet");
    open.answered();
    open.answered(headers(300_000));
    assert.equal((await at(259_999)).length, 2, "only the first call counts");
    assert.deepEqual((await at(260_000)).slice(2), ["next sent"]);
});

test("a provider that gives its tokens back slowly keeps requests without an answer off the budget for longer", async () => {
    // 50,000 of 300,000 left, and 250,000 in six minutes: a whole limit needs 432 seconds.
    const { enter, at } = clockedQueue({ maxWaitMs: 900_000 });
    enter("first", 1).answered(headers(50_000, 360));
    enter("closed", 40_000).answered();
    enter("next", 100_000);
    assert.equal((await at(129_000)).length, 2, "139,000 less 40,000");
    assert.equal((await at(131_000)).length, 3);
});

test("the seconds that a provider rounds down do not end the time of a request without headers too early", async () => {
    // This provider gives 2,500 tokens back in a second. 4,999 are missing, so it says 1 second.
    const { enter, at } = clockedQueue({ maxWaitMs: 200_000 });
    enter("first", 1).answered(headers(295_001, 1));
    enter("closed", 275_000).answered();
    enter("next", 275_000);
    assert.equal((await at(61_000)).length, 2, "the provider has 295,001 + 152,500 less 235,000 or more");
    assert.equal((await at(119_000)).length, 2);
    assert.deepEqual((await at(121_000)).slice(2), ["next sent"], "a whole limit needs two minutes");
});

test("the gateway gives the line the headers of an answer, and none when the request ended without one", async t => {
    const calls = [];
    const createQueue = () => ({
        enter: () => ({ outcome: Promise.resolve("sent"), cancel() {}, answered: (given = {}) => calls.push(given["x-ratelimit-reset-tokens"] ?? null) }),
        tick() {},
    });
    let reply;
    const { gateway, origin } = await withGateway(t, () => reply(), { createQueue });
    const send = signal => fetch(`${behindGateway(gateway.url, "a", "copilot", origin)}/responses`, { method: "POST", body: "{}", signal });
    for (const status of [200, 429]) {
        reply = () => ({ status, headers: headers(50_000), body: {} });
        await (await send()).text();
        await until(() => calls.length === 2);
        assert.deepEqual(calls.splice(0), ["50", null], `status ${status}: the headers first, then the end of the connection`);
    }
    const early = new AbortController();
    reply = () => { early.abort(); return null; };
    await assert.rejects(send(early.signal));
    await until(() => calls.length === 1);
    assert.deepEqual(calls, [null], "the client left before the answer");
});

test("a large request is not overtaken: without a reported time it waits a minute after the last answer", async () => {
    const { enter, at } = clockedQueue();
    const warm = enter("warm", 1);
    const slow = enter("slow", 10_000);
    warm.answered(balance(50_000));
    enter("large", 80_000);
    // Small requests arrive all the time, and each would fit. One answer is still on its way and refreshes the headers.
    for (let second = 1; second <= 20; second++) {
        enter(`small ${second}`, 5_000);
        await at(second * 1_000);
    }
    slow.answered(balance(60_000));
    for (let second = 21; second < 80; second++) assert.deepEqual(await at(second * 1_000), ["warm sent", "slow sent"], `at ${second} s`);
    const log = await at(80_000);
    assert.equal(log[2], "large sent", "a minute after the last answer");
    assert.equal(log[3], "small 1 sent", "then the others, in their order");
});

/** Repeatable random numbers from 0 to 1. */
function randomFrom(seed) {
    let state = seed;
    return () => {
        state = (state + 0x6D2B79F5) | 0;
        let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
        mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
        return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
    };
}

/**
 * Three kinds of provider with 300,000 tokens. `even`: they come back evenly, and the headers say when all are free.
 * `slow`: the same, but in two minutes.
 * `window`: a request counts for a minute, and the headers have no seconds.
 */
const PROVIDERS = {
    even: () => {
        let left = 300_000;
        return { pass: ms => { left = Math.min(300_000, left + ms * 5); }, left: () => left, take: tokens => { left -= tokens; }, report: () => headers(Math.floor(left)) };
    },
    slow: () => {
        let left = 300_000;
        return { pass: ms => { left = Math.min(300_000, left + ms * 2.5); }, left: () => left, take: tokens => { left -= tokens; }, report: () => headers(Math.floor(left), Math.floor((300_000 - left) / 2_500)) };
    },
    window: () => {
        let now = 0;
        const counted = [];
        const left = () => 300_000 - counted.reduce((sum, { at, tokens }) => (at > now - 60_000 ? sum + tokens : sum), 0);
        return { pass: ms => { now += ms; }, left, take: tokens => counted.push({ at: now, tokens }), report: () => balance(Math.floor(left())) };
    },
};

/**
 * Ten minutes of random requests. The provider counts each one at some time between its send and its answer, and reports
 * what was left then. Answers overlap, and some have no headers. Some requests are closed before the provider counts
 * them, or fail without being counted.
 */
async function simulated(kind, seed) {
    const random = randomFrom(seed);
    const provider = PROVIDERS[kind]();
    let now = 0;
    const queue = createTokenQueue({ now: () => now });
    let inLine = 0;
    let answers = 0;
    let underway = [];
    const result = { sent: 0, refused: 0, expired: 0 };
    for (; now < 600_000; now += 100) {
        if (inLine < 4 && random() < 0.02) {
            const bytes = 40_000 + random() * 220_000;
            const place = queue.enter(Math.ceil(bytes / 4));
            inLine += 1;
            place.outcome.then(outcome => {
                inLine -= 1;
                result[outcome] += 1;
                const lasts = 300 + random() * 6_000;
                const uncounted = random() < 0.1 ? (random() < 0.5 ? "closed" : "failed") : null;
                if (outcome === "sent") underway.push({ place, uncounted, tokens: bytes / (4.6 + random() * 5), countsAt: now + random() * lasts, answersAt: now + lasts });
            });
        }
        queue.tick();
        await null;
        for (const request of underway) {
            if (request.report === undefined && now >= request.countsAt) {
                if (request.uncounted === null && request.tokens > provider.left()) result.refused += 1;
                else if (request.uncounted === null) provider.take(request.tokens);
                request.report = provider.report();
            }
            if (now >= request.answersAt) {
                answers += 1;
                request.place.answered(request.uncounted === "closed" || (answers > 1 && random() < 0.1) ? {} : request.report);
            }
        }
        underway = underway.filter(({ answersAt }) => answersAt > now);
        provider.pass(100);
    }
    return result;
}

for (const kind of Object.keys(PROVIDERS)) {
    test(`no order of answers makes the queue send more than the provider has left, and the line goes on (${kind})`, async () => {
        const total = { sent: 0, refused: 0, expired: 0 };
        for (let seed = 1; seed <= 500; seed++) {
            const result = await simulated(kind, seed);
            for (const key of Object.keys(total)) total[key] += result[key];
            assert.equal(result.refused, 0, `seed ${seed}`);
        }
        if (kind !== "slow") assert.equal(total.expired, 0, "no request waited too long");
        assert.ok(total.sent > 500 * (kind === "slow" ? 20 : 40), `the provider had work all the time (${total.sent} requests)`);
    });
}

test("a request without room in the time limit ends by name and is not sent", async t => {
    const { enter, at } = clockedQueue({ maxWaitMs: 5_000 });
    enter("one", 1).answered(balance(0));
    enter("two", 10);
    const three = enter("three", 10);
    await at(4_999);
    three.cancel();
    assert.deepEqual(await at(4_999), ["one sent", "three cancelled"]);
    assert.deepEqual(await at(5_000), ["one sent", "three cancelled", "two expired"]);

    const { seen, post, report } = await withGateway(t, () => ({ headers: balance(0), body: {} }), { createQueue: () => createTokenQueue({ maxWaitMs: 50 }) });
    assert.equal((await post("a")).status, 200);
    const response = await post("a");
    assert.equal(response.status, 400);
    assert.match((await response.json()).error.message, /no room for this request/);
    assert.equal(seen.length, 1);
    const { refusals, longestWaitMs } = await report("a");
    assert.match(refusals[0].message, /no room for this request/);
    assert.ok(longestWaitMs >= 50, `the wait is in the report (${longestWaitMs} ms)`);
    assert.deepEqual(await report("a"), { refusals: [], longestWaitMs: 0 }, "each report starts again");
});

/**
 * The recorder of a real-model test, with a provider that keeps each request open until the test ends it (`replies`).
 * `line` decides when a request leaves the gateway's line. Without `line` the recorder is directly in front of the
 * provider, at an address that has the form of the gateway's.
 */
async function withRecorder(t, { line }, run) {
    const replies = [], arrivedAt = [];
    const createQueue = () => ({ enter: () => ({ outcome: line, cancel() {}, answered() {} }), tick() {} });
    const { seen, headersSeen, gateway, origin } = await withGateway(t, (_count, res) => {
        replies.push(res);
        arrivedAt.push(performance.now());
    }, { createQueue });
    process.env.PS_TEST_MODEL_GATEWAY_URL = gateway.url;
    const baseDir = mkdtempSync(join(tmpdir(), "model-recorder-line-"));
    t.after(() => {
        delete process.env.PS_TEST_MODEL_GATEWAY_URL;
        rmSync(baseDir, { recursive: true });
    });
    const baseUrl = behindGateway(line ? gateway.url : origin, "a", 0, `${origin}/openai/v1`);
    const provider = { id: "p", type: "openai", baseUrl, models: [{ name: "m" }] };
    await withRealModelRecorder({ baseDir }, { allProviders: [provider] }, { model: { provider: "p", ref: "p:m" } }, async recorder => {
        const recorded = JSON.parse(readFileSync(recorder.modelProvidersPath, "utf8")).providers[0].baseUrl;
        /** One request, and its answer: null when the connection was closed. */
        const ask = () => fetch(`${recorded}/responses`, { method: "POST", body: JSON.stringify({ model: "m", input: "hello" }) })
            .then(async response => ({ status: response.status, body: await response.text() })).catch(() => null);
        await run({ seen, headersSeen, replies, arrivedAt, recorder, ask });
    });
}
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

test("a real-model test that ends while its request waits in the line gets the answer, and no error", { timeout: 20_000 }, async t => {
    const line = Promise.withResolvers();
    await withRecorder(t, { line: line.promise }, async ({ seen, headersSeen, replies, recorder, ask }) => {
        const answer = ask();
        await until(() => recorder.requests.length === 1);
        const flushed = recorder.flush();
        await pause(3_500);
        assert.equal(seen.length, 0, "the provider has no request yet");
        line.resolve("sent");
        await until(() => replies.length === 1);
        replies[0].end("ok");
        await flushed;
        assert.deepEqual(recorder.errors, []);
        assert.deepEqual(await answer, { status: 200, body: "ok" });
        assert.equal(recorder.requests[0].status, 200);
        assert.equal(seen.length, 1);
        assert.ok(!headersSeen[0].includes(TELL_WHEN_SENT), "the header is only for the gateway");
    });
});

test("a request that left the line and gets no answer is an error after three seconds", { timeout: 20_000 }, async t => {
    const line = Promise.withResolvers();
    await withRecorder(t, { line: line.promise }, async ({ seen, arrivedAt, recorder, ask }) => {
        const answer = ask();
        await until(() => recorder.requests.length === 1);
        const flushed = recorder.flush();
        await pause(3_500);
        assert.equal(seen.length, 0, "the provider has no request yet");
        assert.deepEqual(recorder.errors, [], "the wait in the line is no error");
        line.resolve("sent");
        await flushed;
        const waited = performance.now() - arrivedAt[0];
        assert.ok(waited > 2_500 && waited < 5_000, `three seconds, with room for a busy machine (${Math.round(waited)} ms)`);
        assert.deepEqual(recorder.errors, ["MODEL_FLUSH_TIMEOUT"]);
        assert.equal(await answer, null, "the client's connection is closed");
        assert.equal(seen.length, 1, "not sent again");
    });
});

for (const [name, line] of [["a provider without the gateway, at an address of the same form", undefined], ["the gateway, with room in the line", Promise.resolve("sent")]]) {
    test(`a request that begins while the recorder waits has only the rest of the three seconds: ${name}`, { timeout: 20_000 }, async t => {
        await withRecorder(t, { line }, async ({ seen, headersSeen, replies, recorder, ask }) => {
            const first = ask();
            await until(() => replies.length === 1);
            const startedAt = performance.now();
            const flushed = recorder.flush();
            const second = ask();
            await until(() => replies.length === 2);
            await pause(1_500 - (performance.now() - startedAt));
            replies[0].end("ok");
            assert.deepEqual(await first, { status: 200, body: "ok" });
            await flushed;
            const waited = performance.now() - startedAt;
            assert.ok(waited > 2_900 && waited < 4_000, `three seconds, and not three more after the first answer (${Math.round(waited)} ms)`);
            assert.deepEqual(recorder.errors, ["MODEL_FLUSH_TIMEOUT"]);
            assert.equal(await second, null);
            assert.equal(seen.length, 2);
            assert.ok(headersSeen.every(names => !names.includes(TELL_WHEN_SENT)), "no provider gets the header");
        });
    });
}

test("the gateway tells the begin and the end of a wait in the line, and nothing when there is room", async t => {
    const line = Promise.withResolvers();
    const outcomes = [Promise.resolve("sent"), line.promise, line.promise];
    const createQueue = () => ({ enter: () => ({ outcome: outcomes.shift(), cancel() {}, answered() {} }), tick() {} });
    const { seen, gateway, origin } = await withGateway(t, () => ({ body: "ok" }), { createQueue });
    const ask = (headers) => {
        const notices = [];
        const answered = new Promise((resolve, reject) => {
            const request = httpRequest(`${behindGateway(gateway.url, "a", 0, origin)}/responses`, { method: "POST", headers }, response => {
                response.resume();
                response.once("end", () => resolve(notices));
            });
            request.on("information", ({ statusCode }) => notices.push([statusCode, seen.length]));
            request.once("error", reject);
            request.end("{}");
        });
        return { notices, answered };
    };
    assert.deepEqual(await ask({ [TELL_WHEN_SENT]: "1" }).answered, [], "it did not wait");
    const waits = ask({ [TELL_WHEN_SENT]: "1" });
    await until(() => waits.notices.length === 1);
    assert.deepEqual(waits.notices, [[102, 1]], "before the provider has it");
    const quiet = ask({});
    line.resolve("sent");
    assert.deepEqual((await waits.answered).map(([status]) => status), [102, 102]);
    assert.deepEqual(await quiet.answered, [], "without the header");
});
