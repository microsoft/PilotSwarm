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
    const upstreams = { 0: `${origin}/openai/v1`, copilot: origin, "copilot-chat": origin };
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
    const live = "copilot-chat-completions-live";
    assert.deepEqual(await refusedFor(live, "copilot-chat"), [], "the request that the test wants refused");
    assert.deepEqual(await refusedFor("copilot-integration-id-live", "copilot", "copilot-sdk"), []);
    assert.deepEqual(await refusedFor(live, "copilot-chat", "copilot-developer-cli"), [403], "its request with the id");
    assert.deepEqual(await refusedFor(live, "0"), [403], "another provider");
    assert.deepEqual(await refusedFor("live-plane", "copilot"), [403], "another file");
    status = 429;
    assert.deepEqual(await refusedFor(live, "copilot-chat"), [429], "a rate limit with the same text");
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
    return { enter, at };
}

test("a request waits until the provider has room, and requests under way count", async () => {
    const { enter, at } = clockedQueue();
    const first = enter("first", 200_000);
    assert.deepEqual(await at(0), ["first sent"], "nothing is known yet");
    first.answered(headers(50_000));
    const second = enter("second", 40_000);
    const third = enter("third", 40_000);
    assert.deepEqual(await at(1_000), ["first sent", "second sent"], "the second request is still under way");
    second.answered(headers(12_000));
    assert.equal((await at(59_999)).length, 2, "the answer says that the budget is used");
    assert.deepEqual((await at(60_000)).slice(2), ["third sent"], "the first request is a minute old");
    third.answered(headers(150_000));
    const above = enter("above the limit", 900_000);
    enter("last", 1);
    assert.equal((await at(119_999)).length, 3);
    assert.deepEqual((await at(120_000)).slice(3), ["above the limit sent"], "it goes alone, when the whole limit is free");
    above.answered({});
    assert.equal((await at(179_999)).length, 4);
    assert.deepEqual((await at(180_000)).slice(4), ["last sent"], "and the next one a minute after its answer");
});

test("answers that arrive in the other order do not bring spent tokens back", async () => {
    const { enter, at } = clockedQueue();
    enter("warm", 1).answered(headers(300_000));
    const a = enter("a", 100_000);
    const b = enter("b", 100_000);
    const large = 150_000;
    enter("large", large);
    enter("small", 10_000);
    await at(1_000);
    // The provider counted a, then b. The answer of b, with 100,000 left, arrives first.
    b.answered(headers(100_000));
    assert.equal((await at(1_001)).length, 3, "a has no answer yet");
    a.answered(headers(200_000));
    assert.deepEqual(await at(60_999), ["warm sent", "a sent", "b sent"], "100,000 are left, not 200,000");
    assert.deepEqual((await at(61_000)).slice(3), ["large sent", "small sent"], "the minute of b is over, so 200,000 are left");
});

test("a request whose answer has no headers stays off the budget until a later report or a minute passed", async () => {
    const { enter, at } = clockedQueue();
    enter("first", 1).answered(headers(50_000));
    enter("second", 40_000).answered({});
    const third = enter("third", 40_000);
    assert.deepEqual(await at(59_999), ["first sent", "second sent"], "10,000 are left");
    assert.deepEqual(await at(60_000), ["first sent", "second sent", "third sent"]);
    third.answered({});

    const other = clockedQueue();
    other.enter("first", 1).answered(headers(50_000));
    other.enter("second", 20_000).answered({});
    // This request was sent after the second answer, so its report contains the second request.
    other.enter("third", 20_000).answered(headers(45_000));
    other.enter("fourth", 45_000);
    assert.deepEqual((await other.at(1)).slice(3), ["fourth sent"]);
});

test("the minute of a request starts at its answer, because the provider can count it until then", async () => {
    const { enter, at } = clockedQueue({ maxWaitMs: 300_000 });
    const old = enter("old", 90_000);
    await at(2_000);
    old.answered(headers(210_000));
    await at(50_000);
    enter("new", 100_000).answered(headers(10_000));
    const next = enter("next", 60_000);
    assert.equal((await at(60_000)).length, 2, "a minute after it was sent, the provider may still count the old request");
    assert.equal((await at(61_999)).length, 2);
    assert.deepEqual((await at(62_000)).slice(2), ["next sent"], "it used 60,000 tokens at least");

    // Without an answer the request stays off the budget. It ends when its connection closes.
    enter("last", 250_000);
    assert.equal((await at(200_000)).length, 3);
    next.answered();
    next.answered(headers(300_000));
    assert.equal((await at(259_999)).length, 3, "only the first call counts");
    assert.deepEqual((await at(260_000)).slice(3), ["last sent"]);
});

test("a refused request used nothing, so nothing comes back for it", async () => {
    const { enter, at } = clockedQueue();
    enter("first", 1).answered(headers(20_000));
    enter("refused", 20_000).answered(headers(20_000), { refused: true });
    await at(30_000);
    enter("later", 10_000).answered(headers(10_000));
    enter("next", 20_000);
    assert.equal((await at(60_000)).length, 3);
    assert.equal((await at(89_999)).length, 3, "only the refused request is a minute old");
    assert.deepEqual((await at(90_000)).slice(3), ["next sent"]);
});

test("a large request is not overtaken: it waits a minute after the last answer at most", async () => {
    const { enter, at } = clockedQueue();
    const warm = enter("warm", 1);
    const slow = enter("slow", 10_000);
    warm.answered(headers(50_000));
    enter("large", 80_000);
    // Small requests arrive all the time, and each would fit. One answer is still on its way and refreshes the headers.
    for (let second = 1; second <= 20; second++) {
        enter(`small ${second}`, 5_000);
        await at(second * 1_000);
    }
    slow.answered(headers(60_000));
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
 * Ten minutes of random requests against a provider that counts each one for a minute, at any time between its send and
 * its answer, and reports what was left then. Answers overlap, and some have no headers.
 */
async function simulatedProvider(seed) {
    const random = randomFrom(seed);
    const limit = 300_000;
    let now = 0;
    const queue = createTokenQueue({ now: () => now });
    const counted = [];
    const left = () => limit - counted.reduce((sum, { at, tokens }) => (at > now - 60_000 ? sum + tokens : sum), 0);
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
                if (outcome === "sent") underway.push({ place, tokens: bytes / (4.6 + random() * 1.2), countsAt: now + random() * lasts, answersAt: now + lasts });
            });
        }
        queue.tick();
        await null;
        for (const request of underway) {
            if (request.report === undefined && now >= request.countsAt) {
                request.refused = request.tokens > left();
                if (request.refused) result.refused += 1;
                else counted.push({ at: now, tokens: request.tokens });
                request.report = Math.floor(left());
            }
            if (now >= request.answersAt) {
                answers += 1;
                request.place.answered(answers > 1 && random() < 0.1 ? {} : headers(request.report), { refused: request.refused });
            }
        }
        underway = underway.filter(({ answersAt }) => answersAt > now);
    }
    return result;
}

test("no order of answers makes the queue send more than the provider has left, and the line goes on", async () => {
    const total = { sent: 0, refused: 0, expired: 0 };
    for (let seed = 1; seed <= 500; seed++) {
        const result = await simulatedProvider(seed);
        for (const key of Object.keys(total)) total[key] += result[key];
        assert.equal(result.refused, 0, `seed ${seed}`);
    }
    assert.equal(total.expired, 0, "no request waited too long");
    assert.ok(total.sent > 500 * 60, `the provider had work all the time (${total.sent} requests)`);
});

test("a request without room in the time limit ends by name and is not sent", async t => {
    const { enter, at } = clockedQueue({ maxWaitMs: 5_000 });
    enter("one", 1).answered(headers(0));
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
