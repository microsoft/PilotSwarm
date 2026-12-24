/**
 * The suite's real-model step (vitest.suite.config.js, test/helpers/model-gateway.mjs): which files run in it, and what
 * the gateway does with a request. The provider here is a local server, so a refusal can be made on purpose.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createServer } from "node:http";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createTokenBudget, startModelGateway, UNLISTED_FILE } from "../helpers/model-gateway.mjs";
import suite, { REAL_MODEL_WORKERS, realModelFiles } from "../../vitest.suite.config.js";
import base from "../../vitest.config.js";

const sdk = fileURLToPath(new URL("../../", import.meta.url));
const REFUSAL = { error: { message: "exceeded token rate limit", type: "too_many_requests", code: "rate_limit_exceeded" } };

/** A provider that answers each request with `answer(body, count)`, and a gateway in front of it. */
async function withGateway(t, answer, { forward = true } = {}) {
    const seen = [];
    const provider = createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        seen.push({ url: req.url, auth: req.headers.authorization, body: Buffer.concat(chunks).toString() });
        const { status = 200, headers = {}, body } = answer(seen.length);
        res.writeHead(status, headers);
        res.end(typeof body === "string" ? body : JSON.stringify(body));
    });
    await new Promise(resolve => provider.listen(0, "127.0.0.1", resolve));
    const gateway = await startModelGateway({ upstreams: [`http://127.0.0.1:${provider.address().port}/openai/v1`], forward });
    t.after(async () => { await gateway.close(); provider.closeAllConnections(); provider.close(); });
    const post = (file, body = { model: "m", input: "hello" }) => fetch(`${gateway.url}/m/${file}/0/responses?x=1`, {
        method: "POST", headers: { authorization: "Bearer k" }, body: JSON.stringify(body),
    });
    const refusals = async file => (await fetch(`${gateway.url}/refusals/${file}`)).json();
    return { seen, post, refusals };
}

test("every listed file exists once, and the two steps cover the suite without overlap", () => {
    assert.equal(new Set(realModelFiles).size, realModelFiles.length, "no duplicate");
    for (const file of realModelFiles) assert.ok(existsSync(`${sdk}${file}`), `${file} exists`);
    const all = readdirSync(`${sdk}test/local`, { recursive: true }).filter(file => file.endsWith(".test.js"));
    assert.ok(realModelFiles.length < all.length / 2, "most files need no real model");
    for (const file of all.filter(name => /real-model\.test\.js$/.test(name))) {
        assert.ok(realModelFiles.includes(`test/local/${file.replaceAll("\\", "/")}`), `${file} is in test/real-model-files.json`);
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
    const response = await post("some-file");
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.message, UNLISTED_FILE);
    assert.equal(seen.length, 0);
    assert.deepEqual(await refusals("some-file"), [{ status: null, message: UNLISTED_FILE }]);
});

test("a request passes unchanged, and an answer is not a refusal", async t => {
    const { seen, post, refusals } = await withGateway(t, () => ({ body: { output: "hi" } }));
    assert.deepEqual(await (await post("a")).json(), { output: "hi" });
    assert.deepEqual(seen, [{ url: "/openai/v1/responses?x=1", auth: "Bearer k", body: JSON.stringify({ model: "m", input: "hello" }) }]);
    assert.deepEqual(await refusals("a"), []);
});

test("a refusal is recorded for its file once, with the provider's reason, and the request is not sent again", async t => {
    const { seen, post, refusals } = await withGateway(t, () => ({ status: 429, body: REFUSAL }));
    assert.equal((await post("a")).status, 429);
    assert.equal(seen.length, 1);
    assert.deepEqual(await refusals("b"), [], "another file has none");
    assert.deepEqual(await refusals("a"), [{ status: 429, message: "exceeded token rate limit" }]);
    assert.deepEqual(await refusals("a"), [], "read once");
});

test("a refusal inside a stream that began with status 200 counts", async t => {
    const { post, refusals } = await withGateway(t, () => ({ body: `event: error\ndata: ${JSON.stringify(REFUSAL)}\n\n` }));
    await (await post("a")).text();
    assert.deepEqual(await refusals("a"), [{ status: 200, message: "exceeded token rate limit" }]);
});

test("the budget holds a request back until the provider has room, and counts requests under way", () => {
    let now = 0;
    const budget = createTokenBudget({ now: () => now });
    const headers = remaining => ({ "x-ratelimit-limit-tokens": "300000", "x-ratelimit-remaining-tokens": String(remaining) });
    assert.ok(budget.fits(200_000), "nothing is known yet");
    budget.observe(headers(50_000));
    assert.ok(budget.fits(40_000));
    budget.start(40_000);
    assert.ok(!budget.fits(40_000), "the first request is still under way");
    budget.observe(headers(12_000));
    budget.end(40_000);
    assert.ok(!budget.fits(40_000), "the answer says that the budget is used");
    assert.ok(budget.fits(10_000));
    now += 59_999;
    assert.ok(!budget.fits(40_000));
    now += 1;
    assert.ok(budget.fits(40_000), "the provider's minute is over");
    assert.ok(budget.fits(900_000), "a request above the limit goes alone");
    budget.start(1);
    assert.ok(!budget.fits(900_000));
});
