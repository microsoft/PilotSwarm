/**
 * The suite's real-model step (vitest.suite.config.js, test/helpers/model-gateway.mjs): which files run in it, and what
 * the gateway does with a request. The provider here is a local server, so a refusal can be made on purpose.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createServer } from "node:http";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ModelProviderRegistry } from "../../dist/model-providers.js";
import modelAccessSetup from "../helpers/model-access.global.mjs";
import {
    behindGateway, catalogBehindGateway, createTokenQueue, startModelGateway, UNLISTED_DECISION_URL, UNLISTED_FILE,
} from "../helpers/model-gateway.mjs";
import suite, { REAL_MODEL_WORKERS, realModelFiles } from "../../vitest.suite.config.js";
import base from "../../vitest.config.js";

const sdk = fileURLToPath(new URL("../../", import.meta.url));
const REFUSAL = { error: { message: "exceeded token rate limit", type: "too_many_requests", code: "rate_limit_exceeded" } };

/** A local provider that answers each request with `answer(count, res)`, and a gateway in front of it. */
async function withGateway(t, answer, { forward = true, createQueue } = {}) {
    const seen = [];
    const provider = createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: Buffer.concat(chunks).toString() });
        const reply = answer(seen.length, res);
        if (!reply) return;
        const { status = 200, headers = {}, body } = reply;
        res.writeHead(status, headers);
        res.end(typeof body === "string" ? body : JSON.stringify(body));
    });
    await new Promise(resolve => provider.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${provider.address().port}`;
    const upstreams = { 0: `${origin}/openai/v1`, copilot: origin };
    const gateway = await startModelGateway({ upstreams, forward, ...(createQueue ? { createQueue } : {}) });
    t.after(async () => { await gateway.close(); provider.closeAllConnections(); provider.close(); });
    const post = (file, body = { model: "m", input: "hello" }, route = "0") => fetch(`${behindGateway(gateway.url, file, route, upstreams[route])}/responses?x=1`, {
        method: "POST", headers: { authorization: "Bearer k" }, body: JSON.stringify(body),
    });
    const report = async file => (await fetch(`${gateway.url}/report/${file}`)).json();
    const refusals = async file => (await report(file)).refusals;
    return { seen, post, report, refusals, gateway, origin };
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

test("the text of an answer that quotes a refusal is not a refusal", async t => {
    const { post, refusals } = await withGateway(t, () => ({ body: `data: ${JSON.stringify({ delta: JSON.stringify(REFUSAL) })}\n\n` }));
    await (await post("a")).text();
    assert.deepEqual(await refusals("a"), []);
});

test("GitHub Copilot's answer that it does not offer a model to this client is not a refusal", async t => {
    const { post, refusals } = await withGateway(t, () => ({ status: 403, body: { error: { message: 'The requested model is not available for integrator "x".' } } }));
    assert.equal((await post("a")).status, 403);
    await until(async () => (await refusals("a")).length === 0);
});

test("each provider of a catalog still loads and gets its requests at its own address", async t => {
    const { seen, gateway, origin } = await withGateway(t, () => ({ body: {} }));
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
    assert.ok(gateway.url !== own.url);
    for (const id of ["root", "deployed", "plain"]) {
        const direct = before.resolve(`${id}:demo`).sdkProvider.baseUrl;
        seen.length = 0;
        for (const base of [direct, behind.resolve(`${id}:demo`).sdkProvider.baseUrl]) {
            await fetch(`${base}/chat/completions`, { method: "POST", body: "{}" });
        }
        assert.equal(seen[1].url, seen[0].url, `${id} gets the request at the same path`);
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

const headers = remaining => ({ "x-ratelimit-limit-tokens": "300000", "x-ratelimit-remaining-tokens": String(remaining) });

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
    return { queue, enter, at };
}

test("a request waits until the provider has room, and requests under way count", async () => {
    const { queue, enter, at } = clockedQueue();
    enter("first", 200_000);
    assert.deepEqual(await at(0), ["first sent"], "nothing is known yet");
    queue.observe(headers(50_000));
    queue.end(200_000);
    enter("second", 40_000);
    enter("third", 40_000);
    assert.deepEqual(await at(1_000), ["first sent", "second sent"], "the second request is still under way");
    queue.observe(headers(12_000));
    queue.end(40_000);
    assert.equal((await at(59_999)).length, 2, "the answer says that the budget is used");
    assert.deepEqual((await at(60_000)).slice(2), ["third sent"], "the first request is a minute old");
    queue.end(40_000);
    enter("above the limit", 900_000);
    assert.deepEqual((await at(61_001)).slice(3), ["above the limit sent"], "it goes alone");
    enter("last", 1);
    assert.equal((await at(61_002)).length, 4);
});

test("the tokens of an own request are free a minute after it was sent, also when later answers arrive", async () => {
    const { queue, enter, at } = clockedQueue();
    enter("old", 90_000);
    queue.observe(headers(210_000));
    queue.end(90_000);
    await at(50_000);
    enter("new", 100_000);
    queue.observe(headers(10_000));
    queue.end(100_000);
    enter("next", 60_000);
    assert.deepEqual(await at(59_999), ["old sent", "new sent"]);
    assert.deepEqual(await at(60_000), ["old sent", "new sent", "next sent"], "the old request used 60,000 tokens at least");
});

test("a large request is not overtaken: it waits a minute after the last answer at most", async () => {
    const { queue, enter, at } = clockedQueue();
    enter("warm", 1);
    enter("slow", 10_000);
    queue.observe(headers(50_000));
    queue.end(1);
    enter("large", 80_000);
    // Small requests arrive all the time, and each would fit. One answer is still on its way and refreshes the headers.
    for (let second = 1; second <= 20; second++) {
        enter(`small ${second}`, 5_000);
        await at(second * 1_000);
    }
    queue.observe(headers(60_000));
    queue.end(10_000);
    for (let second = 21; second < 80; second++) assert.deepEqual(await at(second * 1_000), ["warm sent", "slow sent"], `at ${second} s`);
    const log = await at(80_000);
    assert.equal(log[2], "large sent", "a minute after the last answer");
    assert.equal(log[3], "small 1 sent", "then the others, in their order");
});

test("a request without room in the time limit ends by name and is not sent", async t => {
    const { queue, enter, at } = clockedQueue({ maxWaitMs: 5_000 });
    enter("one", 1);
    queue.observe(headers(0));
    enter("two", 10);
    const three = enter("three", 10);
    await at(4_999);
    three.cancel();
    assert.deepEqual(await at(4_999), ["one sent", "three cancelled"]);
    assert.deepEqual(await at(5_000), ["one sent", "three cancelled", "two expired"]);

    const { seen, post, report } = await withGateway(t, () => ({ headers: headers(0), body: {} }), { createQueue: () => createTokenQueue({ maxWaitMs: 50 }) });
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
