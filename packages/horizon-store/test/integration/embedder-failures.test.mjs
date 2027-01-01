// §4 Embedder failure handling (migration 0015, #408; managed mode, 0016).
//
// The first suite drives embed_http_prepare / embed_http_apply directly with
// synthetic df.http results ({ ok, status, headers, body }), so every failure
// class runs against the real SQL without a failing endpoint. The second suite
// drives the managed tick (0016) with an alias that does not exist, so the
// real ai.embed call fails as 1404 (or ai.embed is absent, also 1404) and the
// lock, pause, budget and selection paths run without a working model. The
// last suite runs the real durable loops: an unreachable host and a loop pair left over
// from an older workflow version use a keyless synthetic endpoint; only the
// recovery from a bad key to the right one needs the real endpoint.

import { describe, it, beforeAll, afterAll, beforeEach } from "vitest";
import assert from "node:assert/strict";
import {
    HAS_DB, HAS_REAL_EMBED, REAL_EMBED_DIM, DB_URL, realEmbedding, syntheticEmbedding,
    makeStore, dropSchemaAndGraph, rawPool, pollUntil,
} from "./_db.mjs";

const AZURE_429_BODY = JSON.stringify({
    error: {
        code: "429",
        message: "Requests to the Embeddings_Create Operation under Azure OpenAI API version 2024-02-01 have "
            + "exceeded token rate limit of your current AIServices S0 pricing tier. Please retry after 60 seconds.",
    },
});

describe.skipIf(!HAS_DB)("embedder failure classes (0015, SQL level)", () => {
    const MODEL = "failure-test-4";
    let store, schema, graph, pool, S;

    beforeAll(async () => {
        ({ store, schema, graph } = await makeStore({ tag: "efail", embeddingDim: 4 }));
        pool = rawPool();
        S = `"${schema}"`;
    }, 120_000);
    afterAll(async () => {
        await store?.close();
        await pool?.end();
        if (schema) await dropSchemaAndGraph(schema, graph);
    }, 120_000);

    beforeEach(async () => {
        await pool.query(`DELETE FROM ${S}.facts`);
        await pool.query(`SELECT ${S}.embedder_state_reset(NULL)`);
        await pool.query(
            `UPDATE ${S}.embedder_state
                SET last_error_code = NULL, last_error_at = NULL, last_error_detail = NULL, last_success_at = NULL
              WHERE id = 1`);
    });

    const seed = (n, text = (i) => `failure-class fact ${i}`) => store.storeFact(
        Array.from({ length: n }, (_, i) => ({ key: `ef/${i}`, value: { text: text(i) }, shared: true })));
    const prepare = async (lane, batch = 8) => {
        const { rows } = await pool.query(
            `SELECT * FROM ${S}.embed_http_prepare($1, $2, 'input', $3, 90)`, [lane, batch, MODEL]);
        return rows[0];
    };
    const idCount = (req) => req.ids.replace(/[{}]/g, "").split(",").filter(Boolean).length;
    const apply = async (lane, req, resp, batch = 8) => {
        const { rows } = await pool.query(
            `SELECT ${S}.embed_http_apply($1, $2::bigint[], $3::timestamptz[], $4::jsonb, $5, $6) AS n`,
            [lane, req.ids, req.updated_ats, JSON.stringify(resp), MODEL, batch]);
        return Number(rows[0].n);
    };
    const ok = (n) => ({
        ok: true, status: 200, headers: {},
        body: JSON.stringify({ data: Array.from({ length: n }, (_, i) => ({ index: i, embedding: [1, 0, 0, i] })) }),
    });
    const okWith = (data) => ({ ok: true, status: 200, headers: {}, body: JSON.stringify({ data }) });
    const fail = (status, body = "", headers = {}) => ({ ok: false, status, headers, body });
    const keysOf = async (req) => (await pool.query(
        `SELECT key FROM ${S}.facts WHERE id = ANY($1::bigint[]) ORDER BY id`, [req.ids])).rows.map((x) => x.key);
    const toRetryLane = (keys) => pool.query(
        `UPDATE ${S}.facts SET last_embed_error = -1, embed_attempts = 0, embed_retry_after = NULL
          WHERE key = ANY($1)`, [keys]);
    const state = async () => (await pool.query(
        `SELECT *, paused_until > clock_timestamp() AS paused,
                extract(epoch FROM paused_until - clock_timestamp()) AS pause_left
           FROM ${S}.embedder_state WHERE id = 1`)).rows[0];
    const rows = async () => (await pool.query(
        `SELECT key, embedding::text AS vec, embedding_model, last_embed_error, embed_attempts,
                extract(epoch FROM embed_retry_after - clock_timestamp()) AS retry_left
           FROM ${S}.facts ORDER BY key`)).rows;
    const unpause = () => pool.query(`UPDATE ${S}.embedder_state SET paused_until = NULL WHERE id = 1`);

    it("classifier: the status decides the class; the body only refines 400/413/422 into 1001", async () => {
        const cases = [
            [null, "", 1599, "endpoint"], [0, "", 1599, "endpoint"], [408, "", 1599, "endpoint"],
            [499, "", 1599, "endpoint"],
            [401, "", 1401, "endpoint"], [407, "", 1401, "endpoint"], [403, "", 1403, "endpoint"],
            [404, "", 1404, "endpoint"], [405, "", 1404, "endpoint"], [410, "", 1404, "endpoint"],
            [429, AZURE_429_BODY, 1429, "endpoint"],
            [500, "", 1500, "ambiguous"], [503, "maximum context length", 1500, "ambiguous"],
            [413, "", 1001, "row"],
            [400, "This model's maximum context length is 8192 tokens", 1001, "row"],
            [422, "input too long", 1001, "row"],
            [400, "invalid input", 1400, "row"], [422, "unprocessable entity", 1400, "row"],
            [418, "", 9999, "ambiguous"], [409, "maximum context length", 9999, "ambiguous"],
            [302, "", 9999, "ambiguous"],
        ];
        for (const [status, body, code, cls] of cases) {
            const { rows: r } = await pool.query(
                `SELECT ${S}.embed_error_code($1, $2) AS code,
                        ${S}.embed_error_class(${S}.embed_error_code($1, $2)) AS cls,
                        ${S}.embed_error_retryable(${S}.embed_error_code($1, $2)) AS retryable`,
                [status, body]);
            assert.equal(r[0].code, code, `status ${status} body ${body.slice(0, 40)}`);
            assert.equal(r[0].cls, cls, `class of ${code}`);
            assert.equal(r[0].retryable, cls !== "row", `retryable(${code})`);
        }
        const { rows: lbl } = await pool.query(`SELECT ${S}.embed_error_label(1429) AS l, ${S}.embed_error_label(1599) AS t`);
        assert.equal(lbl[0].l, "provider_rate_limited");
        assert.equal(lbl[0].t, "provider_transport_error");
    });

    it("Retry-After: any header case, milliseconds, an HTTP date, the message text, clamped to [1, 900]", async () => {
        const secs = async (headers, message = null) => (await pool.query(
            `SELECT ${S}.embed_retry_after_seconds($1::jsonb, $2) AS s`,
            [headers === null ? null : JSON.stringify(headers), message])).rows[0].s;
        assert.equal(await secs({ "Retry-After": "7" }), 7);
        assert.equal(await secs({ "retry-after-ms": "1500" }), 2);
        assert.equal(await secs({ "RETRY-AFTER": "5000" }), 900);
        assert.equal(await secs({ "retry-after": "0" }), 1);
        assert.equal(await secs({}, "Please retry after 42 seconds."), 42);
        assert.equal(await secs({ "retry-after": "soon" }), null);
        assert.equal(await secs(null), null);
        const { rows: d } = await pool.query(
            `SELECT ${S}.embed_retry_after_seconds(jsonb_build_object('Retry-After',
                 to_char((clock_timestamp() + interval '30 seconds') AT TIME ZONE 'UTC', 'Dy, DD Mon YYYY HH24:MI:SS') || ' GMT')) AS s`);
        assert.ok(d[0].s >= 29 && d[0].s <= 31, `HTTP-date Retry-After gave ${d[0].s}`);
    });

    it("backoff doubles from the base and stops at the cap without overflowing", async () => {
        const { rows: b } = await pool.query(
            `SELECT ${S}.embed_backoff_seconds(1, 5, 900) AS a, ${S}.embed_backoff_seconds(2, 5, 900) AS b,
                    ${S}.embed_backoff_seconds(9, 5, 900) AS c, ${S}.embed_backoff_seconds(1000, 30, 3600) AS d,
                    ${S}.embed_backoff_seconds(NULL, 30, 3600) AS e`);
        assert.deepEqual(b[0], { a: 5, b: 10, c: 900, d: 3600, e: 30 });
    });

    it("success stores each vector on its own row and records the success", async () => {
        await seed(3);
        const req = await prepare("batch");
        assert.equal(idCount(req), 3);
        assert.equal(JSON.parse(req.body).input.length, 3);
        assert.equal(await apply("batch", req, ok(3)), 3);
        const { rows: byId } = await pool.query(`SELECT embedding::text AS vec FROM ${S}.facts ORDER BY id`);
        assert.deepEqual(byId.map((x) => x.vec), ["[1,0,0,0]", "[1,0,0,1]", "[1,0,0,2]"],
            "data[i] is stored on the i-th requested id");
        const r = await rows();
        assert.ok(r.every((x) => x.embedding_model === MODEL && x.last_embed_error === null));
        const st = await state();
        assert.ok(st.last_success_at);
        assert.equal(st.batch_inflight_since, null, "apply clears the in-flight marker");
    });

    it("endpoint failure (429): both lanes pause for Retry-After and the rows stay queued", async () => {
        await seed(2);
        const req = await prepare("batch");
        assert.equal(await apply("batch", req, fail(429, AZURE_429_BODY, { "retry-after": "60" })), 0);
        const st = await state();
        assert.equal(st.last_error_code, 1429);
        assert.equal(st.consecutive_failures, 1);
        assert.ok(st.pause_left > 50 && st.pause_left <= 61, `paused ${st.pause_left}s`);
        const r = await rows();
        assert.ok(r.every((x) => x.vec === null && x.last_embed_error === null && x.embed_attempts === 0),
            "rows are untouched");
        assert.equal(await prepare("batch"), undefined, "batch lane waits out the pause");
        await pool.query(`UPDATE ${S}.facts SET last_embed_error = -1 WHERE key = 'ef/0'`);
        assert.equal(await prepare("retry"), undefined, "retry lane waits out the pause too");

        const status = await store.embedderStatus();
        assert.ok(status.pausedUntil, "status reports the pause");
        assert.equal(status.lastError?.code, 1429);
        assert.equal(status.lastError?.label, "provider_rate_limited");
        assert.equal(status.pending, 1);
        assert.equal(status.retryQueued, 1);
    });

    it("endpoint failure without Retry-After backs off exponentially from 5 seconds", async () => {
        await seed(1);
        const req = await prepare("batch");
        await apply("batch", req, fail(401, "Access denied due to invalid subscription key"));
        let st = await state();
        assert.equal(st.last_error_code, 1401);
        assert.ok(st.pause_left > 3 && st.pause_left <= 5.5, `first pause ${st.pause_left}s`);
        await pool.query(
            `SELECT ${S}.embed_record_failure('batch', NULL, NULL, 1401, NULL, $1, 8, 'second 401')`, [MODEL]);
        st = await state();
        assert.equal(st.consecutive_failures, 2);
        assert.ok(st.pause_left > 8 && st.pause_left <= 10.5, `second pause ${st.pause_left}s`);
        assert.equal((await rows())[0].last_embed_error, null);
    });

    it("Retry-After is used as given once; a repeated endpoint failure waits at least the backoff", async () => {
        await seed(1);
        let req = await prepare("batch");
        await apply("batch", req, fail(429, "", { "retry-after": "1" }));
        let st = await state();
        assert.ok(st.pause_left > 0 && st.pause_left <= 1.5, `first pause ${st.pause_left}s follows Retry-After`);

        await unpause();
        req = await prepare("batch");
        await apply("batch", req, fail(429, "", { "retry-after": "1" }));
        st = await state();
        assert.equal(st.consecutive_failures, 2);
        assert.ok(st.pause_left > 8 && st.pause_left <= 10.5, `second pause ${st.pause_left}s is at least backoff(2) = 10 s`);
    });

    it("a success on one lane never cancels the pause the other lane's failure set", async () => {
        for (const [failLane, okLane] of [["batch", "retry"], ["retry", "batch"]]) {
            await pool.query(`DELETE FROM ${S}.facts`);
            await pool.query(`SELECT ${S}.embedder_state_reset(NULL)`);
            await pool.query(`UPDATE ${S}.embedder_state SET last_success_at = NULL WHERE id = 1`);
            await seed(2);
            await toRetryLane(["ef/0"]);
            const reqs = { batch: await prepare("batch"), retry: await prepare("retry") };
            assert.ok(reqs.batch && reqs.retry, "both lanes have a request in flight");

            await apply(failLane, reqs[failLane], fail(429, AZURE_429_BODY, { "retry-after": "60" }));
            assert.equal(await apply(okLane, reqs[okLane], ok(1)), 1, `${okLane}: the vector is still stored`);
            const st = await state();
            assert.ok(st.paused && st.pause_left > 50, `${failLane} failed, then ${okLane} succeeded: the pause survives`);
            assert.equal(st.consecutive_failures, 1, "the failure count survives too");
            assert.ok(st.last_success_at, "the success is recorded");
            assert.equal(await prepare("batch"), undefined);
            assert.equal(await prepare("retry"), undefined);
        }
    });

    it("ambiguous failure (5xx) halves the batch; a head row failing 3 times alone moves to the retry lane", async () => {
        await seed(4);
        let req = await prepare("batch", 4);
        assert.equal(idCount(req), 4);
        await apply("batch", req, fail(500, "upstream error"), 4);
        let st = await state();
        assert.equal(st.batch_limit, 2);
        assert.ok(st.paused && st.pause_left <= 2.5, "ambiguous failures pause briefly");

        await unpause();
        req = await prepare("batch", 4);
        assert.equal(idCount(req), 2);
        await apply("batch", req, fail(503), 4);
        assert.equal((await state()).batch_limit, 1);

        for (let attempt = 1; attempt <= 3; attempt++) {
            await unpause();
            req = await prepare("batch", 4);
            assert.equal(idCount(req), 1, `attempt ${attempt} sends the head row alone`);
            await apply("batch", req, fail(500), 4);
        }
        const r = await rows();
        const moved = r.filter((x) => x.last_embed_error === -1);
        assert.equal(moved.length, 1, "the head row moved to the retry lane");
        assert.equal(moved[0].embed_attempts, 1);
        assert.ok(moved[0].retry_left > 25 && moved[0].retry_left <= 31, `retry in ${moved[0].retry_left}s`);
        assert.equal(r.filter((x) => x.last_embed_error === null).length, 3, "the other rows stay queued");
        st = await state();
        assert.equal(st.head_id, null);

        await unpause();
        req = await prepare("batch", 4);
        assert.equal(idCount(req), 1, "the next row is sent at the reduced limit");
        await apply("batch", req, ok(1), 4);
        assert.equal((await state()).batch_limit, 2, "success doubles the limit");
        req = await prepare("batch", 4);
        assert.equal(idCount(req), 2);
        await apply("batch", req, ok(2), 4);
        assert.equal((await state()).batch_limit, null, "the limit returns to the configured batch");
    });

    it("retry lane: per-row backoff, capped at an hour, never drops the row, and succeeds later", async () => {
        await seed(1);
        await pool.query(`UPDATE ${S}.facts SET last_embed_error = -1, embed_attempts = 1, embed_retry_after = NULL`);
        let req = await prepare("retry");
        assert.equal(idCount(req), 1);
        await apply("retry", req, fail(500));
        let r = (await rows())[0];
        assert.equal(r.last_embed_error, -1);
        assert.equal(r.embed_attempts, 2);
        assert.ok(r.retry_left > 55 && r.retry_left <= 61, `retry in ${r.retry_left}s`);
        assert.equal(await prepare("retry"), undefined, "a row is not retried before its time");

        await pool.query(`UPDATE ${S}.facts SET embed_attempts = 50, embed_retry_after = clock_timestamp() - interval '1 second'`);
        await unpause();
        req = await prepare("retry");
        await apply("retry", req, fail(502));
        r = (await rows())[0];
        assert.equal(r.last_embed_error, -1, "still queued after 51 attempts");
        assert.ok(r.retry_left > 3500 && r.retry_left <= 3601, `capped retry in ${r.retry_left}s`);

        await pool.query(`UPDATE ${S}.facts SET embed_retry_after = clock_timestamp() - interval '1 second'`);
        await unpause();
        req = await prepare("retry");
        await apply("retry", req, fail(429, "", { "Retry-After": "120" }));
        r = (await rows())[0];
        assert.equal(r.embed_attempts, 51, "an endpoint failure pauses the lane instead of counting against the row");
        assert.ok((await state()).pause_left > 110);

        await unpause();
        req = await prepare("retry");
        assert.equal(await apply("retry", req, ok(1)), 1);
        r = (await rows())[0];
        assert.equal(r.last_embed_error, null);
        assert.equal(r.embed_attempts, 0);
        assert.equal(r.vec, "[1,0,0,0]");
    });

    it("retry lane: a rejected input is terminal for that row and does not pause the endpoint", async () => {
        await seed(2);
        await toRetryLane(["ef/0", "ef/1"]);
        let req = await prepare("retry");
        assert.deepEqual(await keysOf(req), ["ef/0"]);
        await apply("retry", req, fail(400, "invalid input"));
        req = await prepare("retry");
        assert.deepEqual(await keysOf(req), ["ef/1"], "the endpoint is not paused");
        await apply("retry", req, fail(400, "This model's maximum context length is 8192 tokens"));
        const r = await rows();
        assert.deepEqual(r.map((x) => x.last_embed_error), [1400, 1001]);
        assert.ok(r.every((x) => x.retry_left === null), "a terminal row has no retry deadline");
        assert.equal((await state()).paused, null);
    });

    it("retry lane: due rows go oldest deadline first, and a row with no deadline before any", async () => {
        await seed(3);
        await toRetryLane(["ef/0", "ef/1", "ef/2"]);
        await pool.query(
            `UPDATE ${S}.facts SET embed_retry_after = clock_timestamp() - CASE key
                 WHEN 'ef/0' THEN interval '1 second' WHEN 'ef/1' THEN interval '1 minute' END
              WHERE key IN ('ef/0', 'ef/1')`);
        const order = [];
        for (let i = 0; i < 3; i++) {
            const req = await prepare("retry");
            order.push(...await keysOf(req));
            assert.equal(await apply("retry", req, ok(1)), 1);
        }
        assert.deepEqual(order, ["ef/2", "ef/1", "ef/0"]);
        assert.equal(await prepare("retry"), undefined, "the lane is empty");
    });

    it("an item without an embedding is a malformed response (1901): the row backs off and the next due row is sent", async () => {
        await seed(2);
        await toRetryLane(["ef/0", "ef/1"]);
        let req = await prepare("retry");
        assert.deepEqual(await keysOf(req), ["ef/0"]);
        assert.equal(await apply("retry", req, okWith([{ index: 0 }])), 0);
        const [r0] = await rows();
        assert.equal(r0.vec, null, "nothing is stored");
        assert.equal(r0.last_embed_error, -1, "the row stays in the retry lane");
        assert.equal(r0.embed_attempts, 1);
        assert.ok(r0.retry_left > 25 && r0.retry_left <= 31, `retry in ${r0.retry_left}s`);
        const st = await state();
        assert.equal(st.last_error_code, 1901);
        assert.equal(st.last_success_at, null, "a malformed response is not a success");

        req = await prepare("retry");
        assert.deepEqual(await keysOf(req), ["ef/1"]);
    });

    it("apply checks every item: an embedding array each, and indexes exactly 0..n-1", async () => {
        const vec = (i) => [1, 0, 0, i];
        const run = async (resp) => {
            await pool.query(`DELETE FROM ${S}.facts`);
            await pool.query(`SELECT ${S}.embedder_state_reset(NULL)`);
            await pool.query(`UPDATE ${S}.embedder_state SET last_error_code = NULL, last_success_at = NULL WHERE id = 1`);
            await seed(2);
            const req = await prepare("batch", 2);
            assert.equal(idCount(req), 2);
            const stored = await apply("batch", req, resp, 2);
            const { rows: byId } = await pool.query(
                `SELECT embedding::text AS vec, last_embed_error FROM ${S}.facts ORDER BY id`);
            return { stored, byId, st: await state() };
        };

        const valid = {
            "no index keys": [{ embedding: vec(0) }, { embedding: vec(1) }],
            "JSON null indexes": [{ index: null, embedding: vec(0) }, { index: null, embedding: vec(1) }],
            "indexes out of order": [{ index: 1, embedding: vec(1) }, { index: 0, embedding: vec(0) }],
        };
        for (const [name, data] of Object.entries(valid)) {
            const { stored, byId, st } = await run(okWith(data));
            assert.equal(stored, 2, `${name}: both vectors stored`);
            assert.deepEqual(byId.map((x) => x.vec), ["[1,0,0,0]", "[1,0,0,1]"], `${name}: each vector on its own row`);
            assert.ok(st.last_success_at, `${name}: a success`);
        }

        const malformed = {
            "a duplicate index": okWith([{ index: 0, embedding: vec(0) }, { index: 0, embedding: vec(1) }]),
            "an out-of-range index": okWith([{ index: 0, embedding: vec(0) }, { index: 2, embedding: vec(1) }]),
            "a negative index": okWith([{ index: -1, embedding: vec(0) }, { index: 0, embedding: vec(1) }]),
            "a string index": okWith([{ index: "0", embedding: vec(0) }, { index: "1", embedding: vec(1) }]),
            "a fractional index": okWith([{ index: 0, embedding: vec(0) }, { index: 0.5, embedding: vec(1) }]),
            "an embedding that is not an array": okWith([{ index: 0, embedding: vec(0) }, { index: 1, embedding: "x" }]),
            "an item without an embedding next to a valid one": okWith([{ index: 0, embedding: vec(0) }, { index: 1 }]),
            "a body without data": { ok: true, status: 200, headers: {}, body: "{}" },
        };
        for (const [name, resp] of Object.entries(malformed)) {
            const { stored, byId, st } = await run(resp);
            assert.equal(stored, 0, `${name}: nothing stored`);
            assert.equal(st.last_error_code, 1901, `${name}: 1901`);
            assert.equal(st.last_success_at, null, `${name}: not a success`);
            assert.equal(st.batch_limit, 1, `${name}: the batch is halved like any ambiguous failure`);
            assert.ok(byId.every((x) => x.vec === null && x.last_embed_error === null), `${name}: rows stay queued`);
        }
    });

    it("a row failure is terminal only for a row sent alone", async () => {
        await seed(2);
        let req = await prepare("batch", 2);
        await apply("batch", req, fail(400, "invalid input"), 2);
        let st = await state();
        assert.equal(st.batch_limit, 1);
        assert.equal(st.paused, null, "a row failure does not pause the endpoint");
        assert.ok((await rows()).every((x) => x.last_embed_error === null), "no row is blamed for a batch failure");

        req = await prepare("batch", 2);
        assert.equal(idCount(req), 1);
        await apply("batch", req, fail(400, "invalid input"), 2);
        const r = await rows();
        assert.deepEqual(r.map((x) => x.last_embed_error).sort(), [1400, null], "only the row sent alone is terminal");
    });

    it("oversized input is marked 1001 without a call; the rest of the window is still sent", async () => {
        await seed(3, (i) => (i === 1 ? "x".repeat(9000) : `small fact ${i}`));
        const req = await prepare("batch");
        assert.equal(idCount(req), 2);
        assert.equal(JSON.parse(req.body).input.length, 2);
        const r = await rows();
        assert.equal(r[1].last_embed_error, 1001);
        assert.equal(r[0].last_embed_error, null);
        assert.equal(r[2].last_embed_error, null);
    });

    it("a stale in-flight marker counts as a transport failure (1599) and pauses the endpoint", async () => {
        await seed(1);
        assert.ok(await prepare("batch"));
        assert.equal(await prepare("batch"), undefined, "a fresh in-flight request is not duplicated");
        await pool.query(`UPDATE ${S}.embedder_state SET batch_inflight_since = clock_timestamp() - interval '5 minutes'`);
        assert.equal(await prepare("batch"), undefined, "the stale marker pauses the lane");
        const st = await state();
        assert.equal(st.last_error_code, 1599);
        assert.equal(st.batch_inflight_since, null);
        assert.ok(st.paused);
        assert.equal((await rows())[0].last_embed_error, null, "the row stays queued");
    });

    it("a result for a row edited since selection is discarded", async () => {
        await seed(1);
        const req = await prepare("batch");
        await store.storeFact({ key: "ef/0", value: { text: "edited while in flight" }, shared: true });
        assert.equal(await apply("batch", req, ok(1)), 0);
        assert.equal((await rows())[0].vec, null);
        const st = await state();
        assert.ok(st.last_success_at, "the call itself succeeded");
        assert.equal(st.last_error_code, null);
        assert.equal(st.consecutive_failures, 0);
        await apply("batch", req, fail(400, "invalid input"));
        assert.equal((await rows())[0].last_embed_error, null, "a stale failure is not recorded on the edited row");
    });

    it("requeueEmbedFailures: default codes exclude 1400, the retry lane and deleted rows; explicit codes are honoured", async () => {
        await seed(7);
        const codes = [-1, 1001, 1429, 1500, 1599, 1400, 1429];
        for (let i = 0; i < codes.length; i++) {
            await pool.query(
                `UPDATE ${S}.facts SET last_embed_error = $1, embed_attempts = 4, embed_retry_after = clock_timestamp()
                  WHERE key = $2`, [codes[i], `ef/${i}`]);
        }
        await pool.query(`UPDATE ${S}.facts SET deleted_at = now() WHERE key = 'ef/6'`);
        await pool.query(`UPDATE ${S}.embedder_state SET paused_until = clock_timestamp() + interval '60 seconds' WHERE id = 1`);
        const etags = (await pool.query(`SELECT key, etag FROM ${S}.facts ORDER BY key`)).rows;

        const before = await store.embedderStatus();
        assert.equal(before.retryQueued, 1);
        assert.deepEqual(before.failed, { "1001": 1, "1400": 1, "1429": 1, "1500": 1, "1599": 1 });

        assert.deepEqual(await store.requeueEmbedFailures(), { requeued: 4 });
        let r = await rows();
        assert.equal(r[0].last_embed_error, -1, "the retry lane is not requeued by default");
        assert.equal(r[0].embed_attempts, 4);
        assert.equal(r[5].last_embed_error, 1400, "1400 is not requeued by default");
        assert.equal(r[6].last_embed_error, 1429, "a deleted row is not requeued");
        for (const x of r.slice(1, 5)) {
            assert.equal(x.last_embed_error, null);
            assert.equal(x.embed_attempts, 0);
            assert.equal(x.retry_left, null);
        }
        assert.deepEqual((await pool.query(`SELECT key, etag FROM ${S}.facts ORDER BY key`)).rows, etags,
            "requeue does not change etags");
        const st = await state();
        assert.ok(st.paused && st.pause_left > 50, "requeue does not cancel the endpoint pause");
        assert.equal(await prepare("batch"), undefined, "requeued rows wait out the pause");

        assert.deepEqual(await store.requeueEmbedFailures({ codes: [1400] }), { requeued: 1 });
        assert.equal((await rows())[5].last_embed_error, null);
        assert.deepEqual(await store.requeueEmbedFailures({ codes: [-1] }), { requeued: 1 });
        r = await rows();
        assert.equal(r[0].last_embed_error, null, "an explicit -1 empties the retry lane into the batch lane");
        assert.equal(r[0].embed_attempts, 0);
        assert.equal(r[0].retry_left, null);
        await assert.rejects(() => store.requeueEmbedFailures({ codes: [] }), /non-empty array/);
    });

    it("df.setvar accepts an empty string, which is how an absent key is cleared", async () => {
        const name = `hz_${schema}_key`;
        await pool.query(`SELECT df.setvar($1, 'probe')`, [name]);
        await pool.query(`SELECT df.setvar($1, '')`, [name]);
        const { rows: v } = await pool.query(`SELECT nullif(df.getvar($1), '') AS v`, [name]);
        assert.equal(v[0].v, null);
    });

    // Last in this suite: it stages an embedder config for the schema.
    it("pending counts what the loops would embed: for the running model, or for a staged one", async () => {
        await seed(3);
        assert.equal(await apply("batch", await prepare("batch"), ok(3)), 3);
        await store.storeFact({ key: "ef/new", value: { text: "not embedded yet" }, shared: true });
        const read = async (model) => (await pool.query(
            `SELECT ${S}.embedder_state_read($1) AS s`, [model])).rows[0].s;

        await pool.query(`UPDATE ${S}.embedder_state SET workflow_model = NULL WHERE id = 1`);
        assert.equal((await read(null)).pending, 1, "no known model: only rows without a vector");

        await pool.query(`SELECT ${S}.embedder_state_reset(NULL, $1)`, [MODEL]);
        const running = await read(null);
        assert.equal(running.pending, 1, "rows embedded by the running model are done");
        assert.match(running.workflowVersion, /^0016:(no)?cof$/);
        assert.equal(running.workflowVersion, running.currentWorkflowVersion);
        assert.equal((await read("model-b")).pending, 4, "a staged model re-embeds every row");

        await pool.query(`SELECT ${S}.embedder_state_reset(NULL, 'model-b')`);
        assert.equal((await read(null)).pending, 4, "loops running model B count every row");

        await store.configureEmbedder(syntheticEmbedding({ model: MODEL }));
        const status = await store.embedderStatus();
        assert.equal(status.running, false);
        assert.equal(status.pending, 1, "stopped loops count against the staged model");
    });
});

describe.skipIf(!HAS_DB)("managed embedder (0016, SQL level)", () => {
    const MODEL = "managed-sql-4";
    // No alias by this name exists. Where ai.embed is installed the call fails
    // with 42704; where it is not, with 42883. Both are 1404, an endpoint error.
    const NO_ALIAS = `hz-no-such-alias-${Math.random().toString(36).slice(2, 8)}`;
    let store, factStore, schema, graph, pool, S;

    beforeAll(async () => {
        ({ store, factStore, schema, graph } = await makeStore({ tag: "mfail", embeddingDim: 4 }));
        pool = rawPool();
        S = `"${schema}"`;
    }, 120_000);
    afterAll(async () => {
        await store?.close();
        await pool?.end();
        if (schema) await dropSchemaAndGraph(schema, graph);
    }, 120_000);

    beforeEach(async () => {
        await pool.query(`DELETE FROM ${S}.facts`);
        await pool.query(`DELETE FROM ${S}.embedder_token_usage`);
        await pool.query(`SELECT ${S}.embedder_state_reset(NULL)`);
        await pool.query(
            `UPDATE ${S}.embedder_state
                SET last_error_code = NULL, last_error_at = NULL, last_error_detail = NULL, last_success_at = NULL
              WHERE id = 1`);
    });

    const seed = (facts) => store.storeFact(facts.map(([key, text]) => ({ key, value: { text }, shared: true })));
    // fp and gen are the workflow fingerprint and generation the loops pass.
    const tick = async (lane = "batch", { client = pool, dim = 4, items = 100, budget = 60_000, fp, gen } = {}) => {
        const args = [lane, NO_ALIAS, MODEL, dim, items, budget];
        if (fp !== undefined || gen !== undefined) args.push(fp ?? null);
        if (gen !== undefined) args.push(gen);
        const extra = args.slice(6).map((_, i) => `, $${7 + i}`).join("");
        return (await client.query(
            `SELECT ${S}.embed_managed_tick($1, $2, $3, $4, 16000, $5, $6${extra}) AS r`, args)).rows[0].r;
    };
    const state = async () => (await pool.query(
        `SELECT *, coalesce(paused_until > clock_timestamp(), false) AS paused
           FROM ${S}.embedder_state WHERE id = 1`)).rows[0];
    const unpause = () => pool.query(`UPDATE ${S}.embedder_state SET paused_until = NULL WHERE id = 1`);
    const seqs = async () => (await pool.query(
        `SELECT (SELECT last_value::text || ':' || is_called FROM ${S}.embed_managed_batch_seq) AS batch,
                (SELECT last_value::text || ':' || is_called FROM ${S}.embed_managed_retry_seq) AS retry`)).rows[0];
    const ledger = async () => (await pool.query(
        `SELECT count(*)::int AS n, coalesce(sum(tokens), 0)::int AS tokens FROM ${S}.embedder_token_usage`)).rows[0];
    const rows = async () => (await pool.query(
        `SELECT key, embedding::text AS vec, embedding_model, last_embed_error FROM ${S}.facts ORDER BY key`)).rows;
    const stateRead = async () => (await pool.query(`SELECT ${S}.embedder_state_read($1) AS s`, [MODEL])).rows[0].s;
    // ASCII text whose embed input (key, newline, value) is 3 * tokens
    // characters, so the tick estimates exactly `tokens`.
    const sized = (key, tokens) => [key, "a".repeat(3 * tokens - key.length - 13)];

    it("classifier: the SQLSTATE first, then the message text; every code keeps its 0015 class", async () => {
        const RATE = "RateLimitReached: Requests to the Embeddings_Create Operation have exceeded call rate limit. "
            + "Please retry after 37 seconds.";
        const cases = [
            ["42704", `model "${NO_ALIAS}" does not exist`, 1404, "endpoint"],
            ["42883", "function ai.embed(text[]) does not exist", 1404, "endpoint"],
            ["3F000", 'schema "ai" does not exist', 1404, "endpoint"],
            ["42501", "permission denied for function embed", 1403, "endpoint"],
            ["XX000", RATE, 1429, "endpoint"],
            ["XX000", "error sending request for url (https://example.invalid/embeddings)", 1599, "endpoint"],
            ["XX000", "connection reset by peer", 1599, "endpoint"],
            ["XX000", "operation timed out", 1599, "endpoint"],
            ["XX000", "Unauthorized: access denied due to an invalid subscription key", 1401, "endpoint"],
            ["XX000", "Forbidden", 1403, "endpoint"],
            ["XX000", "Must be less than or equal to 1536", 1404, "endpoint"],
            ["XX000", "invalid_request_error: This model does not support specifying dimensions", 1404, "endpoint"],
            ["XX000", "OperationNotSupported: The embeddings operation does not work with the specified model", 1404, "endpoint"],
            ["XX000", "invalid_request_error: '$.input' is invalid", 1400, "row"],
            ["XX000", "'$.input[0]' cannot be an empty string", 1400, "row"],
            ["XX000", "invalid_request_error: This model's maximum input length is 8192 tokens, however you requested 15809 tokens", 1001, "row"],
            ["XX000", "ServiceUnavailable: the service is temporarily unavailable", 1500, "ambiguous"],
            ["XX000", "something nobody has seen before", 9999, "ambiguous"],
        ];
        for (const [sqlstate, message, code, cls] of cases) {
            const { rows: r } = await pool.query(
                `SELECT ${S}.embed_managed_error_code($1, $2) AS code,
                        ${S}.embed_error_class(${S}.embed_managed_error_code($1, $2)) AS cls,
                        ${S}.embed_error_retryable(${S}.embed_managed_error_code($1, $2)) AS retryable`,
                [sqlstate, message]);
            assert.equal(r[0].code, code, `${sqlstate} ${message}`);
            assert.equal(r[0].cls, cls, `class of ${code}`);
            assert.equal(r[0].retryable, cls !== "row", `retryable(${code})`);
        }
        const { rows: [hint] } = await pool.query(`SELECT ${S}.embed_retry_after_seconds(NULL, $1) AS s`, [RATE]);
        assert.equal(hint.s, 37, "the rate-limit message carries the wait");
    });

    it("ai.embed gets the configured dimensions, except for the two 1536-wide models named by the label", async () => {
        const cases = [
            ["text-embedding-3-small", 1536, null],
            [" Text-Embedding-3-Small ", 1536, null],
            ["text-embedding-ada-002", 1536, null],
            ["text-embedding-3-large", 1536, 1536],
            ["text-embedding-3-large", 3072, 3072],
            ["text-embedding-3-small", 512, 512],
            ["some-other-model", 1536, 1536],
            [null, 1536, 1536],
        ];
        for (const [model, dim, expected] of cases) {
            const { rows: [r] } = await pool.query(`SELECT ${S}.embed_managed_dimensions($1, $2) AS d`, [model, dim]);
            assert.equal(r.d, expected, `${model} at ${dim}`);
        }
    });

    it("error text is scrubbed of URLs, host names, the region and the pricing tier", async () => {
        const scrub = async (text) => (await pool.query(`SELECT ${S}.embed_scrub_detail($1) AS t`, [text])).rows[0].t;
        const out = await scrub(
            "error sending request for url (https://your-resource.openai.azure.com/openai/deployments/emb/embeddings?api-version=2024-02-01): "
            + "host example-foundry.cognitiveservices.azure.com; Requests in East US 2 have exceeded the token rate limit "
            + "of your current AIServices S0 pricing tier.");
        console.log(`  scrubbed: ${out}`);
        assert.doesNotMatch(out, /:\/\/|your-resource|example-foundry|azure\.com|East US|S0/);
        assert.match(out, /\(<url>\)/);
        assert.match(out, /host <host>;/);
        assert.match(out, /in <region> have exceeded/);
        assert.match(out, /current <tier> pricing tier/);
        const plain = `ai.embed 42704: model "${NO_ALIAS}" does not exist`;
        assert.equal(await scrub(plain), plain, "text without those parts is unchanged");
    });

    it("an alias that cannot embed: the call fails as 1404, is charged, pauses and records configError; the rows stay pending", async () => {
        await seed([["m/a", "A fact the alias cannot embed."], ["m/oversized", "y".repeat(9000)], ["m/b", "Another fact."]]);
        const before = await seqs();
        const r = await tick();
        console.log(`  tick: ${JSON.stringify(r)}`);
        assert.equal(r.code, 1404);
        assert.equal(r.picked, 2);
        assert.equal(r.stored, 0);
        assert.equal(r.marked, 1, "the oversized fact is marked after the call, whatever its outcome");
        assert.ok(r.tokens > 0);
        assert.deepEqual(await ledger(), { n: 1, tokens: r.tokens }, "a failed call is charged its estimate");
        assert.notEqual((await seqs()).batch, before.batch, "the call took a sequence value");

        const st = await state();
        assert.equal(st.paused, true);
        assert.equal(st.last_error_code, 1404);
        assert.match(st.config_error ?? "", /^ai\.embed (42704|42883|3F000): /);
        for (const text of [st.config_error, st.last_error_detail]) {
            assert.match(text ?? "", /^ai\.embed /);
            assert.doesNotMatch(text, /:\/\//);
        }
        const { rows: [synced] } = await pool.query(
            `SELECT s.managed_batch_ticks = q.last_value AS ok FROM ${S}.embedder_state s, ${S}.embed_managed_batch_seq q`);
        assert.equal(synced.ok, true, "the finished tick is recorded");

        const byKey = Object.fromEntries((await rows()).map((x) => [x.key, x]));
        for (const key of ["m/a", "m/b"]) {
            assert.equal(byKey[key].last_embed_error, null, key);
            assert.equal(byKey[key].vec, null, key);
        }
        assert.equal(byKey["m/oversized"].last_embed_error, 1001);
        const read = await stateRead();
        assert.equal(read.lastErrorCode, 1404);
        assert.equal(read.configError, st.config_error);
        assert.equal(Number(read.tokensLastMinute), r.tokens);
        assert.equal(Number(read.pending), 2, "the facts stay pending, not failed");
        assert.deepEqual(read.failed, { 1001: 1 });

        assert.equal((await tick()).skipped, "paused");
        assert.deepEqual(await ledger(), { n: 1, tokens: r.tokens }, "a paused lane is not charged");
    });

    it("one tick at a time across both lanes: while one is open the other skips, with no sequence value or charge", async () => {
        const a = await pool.connect();
        try {
            await a.query("BEGIN");
            assert.equal((await tick("batch", { client: a })).skipped, "idle");
            const idleHeld = [await seqs(), await ledger()];
            assert.equal((await tick("retry")).skipped, "locked");
            assert.equal((await tick("batch")).skipped, "locked", "duplicate loops of one lane skip too");
            assert.deepEqual([await seqs(), await ledger()], idleHeld);
            await a.query("COMMIT");
            assert.equal((await tick("retry")).skipped, "idle");

            // A failing call holds the lock until its pause commits, so the
            // other lane cannot call in between.
            await seed([["lock/batch", "A fact for the batch lane."], ["lock/retry", "A fact for the retry lane."]]);
            await pool.query(`UPDATE ${S}.facts SET last_embed_error = -1, embed_retry_after = NULL WHERE key = 'lock/retry'`);
            await a.query("BEGIN");
            assert.equal((await tick("batch", { client: a })).code, 1404);
            const failHeld = [await seqs(), await ledger()];
            assert.equal((await tick("retry")).skipped, "locked");
            assert.deepEqual([await seqs(), await ledger()], failHeld);
            await a.query("COMMIT");
            assert.equal((await tick("retry")).skipped, "paused", "the retry lane sees the pause before it calls");
            assert.equal((await ledger()).n, 1, "only the batch call was charged");
        } finally {
            await a.query("ROLLBACK").catch(() => {});
            a.release();
        }
    });

    it("a dimension the column cannot store is a configuration error: no call, no row touched; search raises HZE01", async () => {
        await seed([["dim/embedded", "Already embedded."], ["dim/pending", "Waiting for a vector."]]);
        await pool.query(
            `UPDATE ${S}.facts SET embedding = '[1,0,0,0]', embedding_model = $1 WHERE key = 'dim/embedded'`, [MODEL]);
        const beforeRows = await rows();
        const before = await seqs();

        assert.deepEqual(await tick("batch", { dim: 512 }), { lane: "batch", skipped: "config", code: 1404 });
        const st = await state();
        assert.equal(st.paused, true);
        assert.equal(st.last_error_code, 1404);
        assert.match(st.config_error ?? "", /dimension 512 does not match the facts\.embedding column \(vector\(4\)\)/);
        assert.deepEqual(await seqs(), before, "no call was made");
        assert.deepEqual(await ledger(), { n: 0, tokens: 0 });
        assert.deepEqual(await rows(), beforeRows, "the stored vector and the pending fact are untouched");
        assert.equal((await tick("batch", { dim: 512 })).skipped, "paused", "the pause holds");

        const { rows: [{ c: check }] } = await pool.query(
            `SELECT ${S}.embedder_managed_check($1, $2, 512) AS c`, [NO_ALIAS, MODEL]);
        assert.equal(check.ok, false);
        assert.equal(check.columnDim, 4);
        assert.equal(Number(check.relabelRows), 0);
        assert.ok(check.errors.some((e) => /dimension 512 does not match/.test(e)), JSON.stringify(check.errors));

        const search = (dim) => pool.query(
            `SELECT * FROM ${S}.facts_search_semantic_text($1, $2, $3, $4, 'reader', ARRAY[]::text[], true,
                                                         NULL, NULL, NULL, 0, 10)`,
            ["waiting", NO_ALIAS, dim, MODEL]);
        await assert.rejects(search(512), (err) => err.code === "HZE01" && /dimension 512/.test(err.message));
        await assert.rejects(search(4), (err) => err.code === "HZE01" && /query embedding failed/.test(err.message));
    });

    it("registry alias: an exact match on alias-named columns only; without one the answer is unknown", async () => {
        const match = async (registry, alias) => (await pool.query(
            `SELECT ${S}.embed_registry_alias($1::jsonb, $2) AS r`, [JSON.stringify(registry), alias])).rows[0].r;
        const registry = [
            { model_alias: "default-embedding", model_name: "text-embedding-3-small", status: "active", kind: "alias" },
            { model_alias: "chat", model_name: "gpt-4o", status: "active", kind: "chat" },
        ];
        assert.deepEqual(await match(registry, "default-embedding"), { hasAliasColumn: true, entry: registry[0] });
        for (const other of ["text-embedding-3-small", "active", "alias", "model_alias", "Default-Embedding", "default"]) {
            assert.deepEqual(await match(registry, other), { hasAliasColumn: true, entry: null }, other);
        }
        assert.deepEqual(await match([{ name: "default-embedding", status: "active" }], "default-embedding"),
            { hasAliasColumn: false, entry: null }, "no alias column");
        for (const odd of [[], {}, [1, "default-embedding", null]]) {
            assert.deepEqual(await match(odd, "default-embedding"), { hasAliasColumn: false, entry: null }, JSON.stringify(odd));
        }

        // embedder_managed_check reads model_registry.model_list_all(). Where
        // the cluster has no registry, stub one inside a rolled-back transaction.
        const c = await pool.connect();
        try {
            const { rows: [reg] } = await c.query(
                `SELECT to_regprocedure('model_registry.model_list_all()') IS NOT NULL AS present`);
            if (reg.present) {
                console.log("  model_registry is installed: the stubbed registry check is not run here");
                return;
            }
            const check = async (alias) => (await c.query(
                `SELECT ${S}.embedder_managed_check($1, $2, 4) AS r`, [alias, MODEL])).rows[0].r;
            await c.query("BEGIN");
            await c.query("CREATE SCHEMA model_registry");
            await c.query(
                `CREATE FUNCTION model_registry.model_list_all() RETURNS TABLE(model_alias text, model_name text, status text)
                 LANGUAGE sql AS $$ SELECT 'default-embedding'::text, 'text-embedding-3-small'::text, 'active'::text $$`);
            assert.equal((await check("default-embedding")).aliasRegistered, true);
            const missing = await check("text-embedding-3-small");
            assert.equal(missing.aliasRegistered, false);
            assert.ok(missing.errors.includes(
                "model alias text-embedding-3-small is not registered (model_registry.model_list_all())"),
                JSON.stringify(missing.errors));
            await c.query("DROP FUNCTION model_registry.model_list_all()");
            await c.query(
                `CREATE FUNCTION model_registry.model_list_all() RETURNS TABLE(name text, status text)
                 LANGUAGE sql AS $$ SELECT 'default-embedding'::text, 'active'::text $$`);
            const unknown = await check("text-embedding-3-small");
            assert.equal(unknown.aliasRegistered, null);
            assert.ok(!unknown.errors.some((e) => /not registered/.test(e)), JSON.stringify(unknown.errors));
        } finally {
            await c.query("ROLLBACK").catch(() => {});
            c.release();
        }
    });

    it("token ledger: an idle batch tick prunes rows over two minutes old, the retry lane never prunes, the budget reads 60 s", async () => {
        await seed([["ledger/retry", "A fact waiting in the retry lane."]]);
        await pool.query(
            `UPDATE ${S}.facts SET last_embed_error = -1, embed_attempts = 1,
                    embed_retry_after = clock_timestamp() + interval '1 hour'`);
        await pool.query(
            `INSERT INTO ${S}.embedder_token_usage (at, tokens) VALUES
                 (clock_timestamp() - interval '5 minutes', 60000),
                 (clock_timestamp() - interval '61 seconds', 60000),
                 (clock_timestamp(), 10)`);
        const kept = async () => (await pool.query(
            `SELECT tokens FROM ${S}.embedder_token_usage ORDER BY at`)).rows.map((x) => x.tokens);

        assert.equal((await tick("retry")).skipped, "idle", "the retry fact is not due yet");
        assert.deepEqual(await kept(), [60000, 60000, 10], "the retry lane does not prune");
        assert.equal((await tick("batch")).skipped, "idle", "no fact waits for the batch lane");
        assert.deepEqual(await kept(), [60000, 10], "the idle batch tick pruned the row over two minutes old");
        assert.equal(Number((await stateRead()).tokensLastMinute), 10, "the budget counts the last 60 seconds");

        await pool.query(`UPDATE ${S}.facts SET embed_retry_after = clock_timestamp() - interval '1 second'`);
        const r = await tick("retry");
        assert.equal(r.picked, 1, "60000 tokens spent 61 seconds ago no longer block a call");
        assert.equal(r.code, 1404);
    });

    it("selection: facts in id order up to exactly the token cap, never past the budget left", async () => {
        await seed(Array.from({ length: 9 }, (_, i) => sized(`cap/${i}`, 2000)));
        const { rows: est } = await pool.query(
            `SELECT ceil(char_length(key || E'\\n' || value::text) / 3.0)::int AS t FROM ${S}.facts ORDER BY id`);
        assert.deepEqual(est.map((x) => x.t), Array(9).fill(2000), "each fact is estimated at 2000 tokens");

        let r = await tick();
        assert.deepEqual([r.picked, r.tokens], [8, 16_000], "eight facts fill the 16000-token cap exactly; the ninth waits");

        const withUsed = async (used) => {
            await unpause();
            await pool.query(`DELETE FROM ${S}.embedder_token_usage`);
            await pool.query(`INSERT INTO ${S}.embedder_token_usage (tokens) VALUES ($1)`, [used]);
            return tick();
        };
        r = await withUsed(50_000);
        assert.deepEqual([r.picked, r.tokens], [5, 10_000], "10000 tokens left: exactly five facts");
        r = await withUsed(50_001);
        assert.deepEqual([r.picked, r.tokens], [4, 8_000]);
        r = await withUsed(59_000);
        assert.equal(r.skipped, "budget", "with tokens used this minute, a first fact larger than what is left waits");
        assert.equal(r.marked, 0);
    });

    it("a window of facts that can never embed is marked without a call, a sequence value or a charge", async () => {
        await seed([["bad/oversized", "z".repeat(9000)]]);
        const before = await seqs();
        assert.deepEqual(await tick(), { lane: "batch", skipped: "idle", marked: 1 });
        assert.deepEqual(await seqs(), before);
        assert.deepEqual(await ledger(), { n: 0, tokens: 0 });
        assert.equal((await rows())[0].last_embed_error, 1001);
        assert.equal((await state()).paused, false);
    });

    it("a tick that took a sequence value and never finished counts once as a transport failure (1599)", async () => {
        await pool.query(`SELECT nextval('${S}.embed_managed_batch_seq')`);
        assert.equal((await tick()).skipped, "paused");
        const st = await state();
        assert.equal(st.last_error_code, 1599);
        assert.match(st.last_error_detail ?? "", /did not complete/);
        assert.equal(st.consecutive_failures, 1);
        await unpause();
        assert.equal((await tick()).skipped, "idle", "the missing tick is counted once");
        assert.equal((await state()).consecutive_failures, 1);
    });

    // Runs a tick of the loops started under fingerprint `old` while another
    // session holds the state row, as configureEmbedder's reset does while it
    // commits. Once the tick waits on that row, the reset to `next` commits.
    // The two sessions come from their own pool, so `pool` stays free to poll.
    const tickAcrossReset = async ({ old = "fp-old", next = "fp-new", afterReset, ...opts } = {}) => {
        await pool.query(`SELECT ${S}.embedder_state_reset($1)`, [old]);
        const gen = (await state()).workflow_generation;
        await afterReset?.();
        const sessions = rawPool();
        const resetter = await sessions.connect();
        const ticker = await sessions.connect();
        let pending;
        try {
            await resetter.query("BEGIN");
            await resetter.query(`SELECT 1 FROM ${S}.embedder_state WHERE id = 1 FOR UPDATE`);
            const { rows: [{ pid }] } = await ticker.query("SELECT pg_backend_pid() AS pid");
            let settled = false;
            pending = tick(opts.lane ?? "batch", { ...opts, client: ticker, fp: old, gen }).finally(() => { settled = true; });
            await pollUntil(async () => settled || (await pool.query(
                `SELECT wait_event_type = 'Lock' AS waiting FROM pg_stat_activity WHERE pid = $1`, [pid])).rows[0]?.waiting,
            { label: "the tick waits on the state row", timeoutMs: 60_000, everyMs: 50 });
            assert.equal(settled, false, "the tick reached a write while the reset was open");
            await resetter.query(`SELECT ${S}.embedder_state_reset($1)`, [next]);
            await resetter.query("COMMIT");
            return await pending;
        } finally {
            await resetter.query("ROLLBACK").catch(() => {});
            await pending?.catch(() => {});
            resetter.release();
            ticker.release();
            await sessions.end();
        }
    };

    it("a reset during the call supersedes the tick: only its charge and tick counter are recorded", async () => {
        await seed([["sup/a", "A fact the old alias was embedding."], ["sup/oversized", "y".repeat(9000)]]);
        const r = await tickAcrossReset();
        console.log(`  superseded tick: ${JSON.stringify(r)}`);
        assert.deepEqual(r, { lane: "batch", skipped: "superseded", code: 1404 }, "the old alias failed, but after the reset");

        const st = await state();
        assert.equal(st.workflow_fingerprint, "fp-new");
        assert.equal(st.paused, false, "the new loops are not paused by the old alias");
        assert.equal(st.config_error, null, "nor given its configError");
        assert.equal(st.last_error_code, null);
        assert.equal(st.consecutive_failures, 0);
        for (const row of await rows()) assert.equal(row.last_embed_error, null, `${row.key} is left for the new loops`);
        assert.equal((await ledger()).n, 1, "the call is still charged against the rate limit");
        const { rows: [synced] } = await pool.query(
            `SELECT s.managed_batch_ticks = q.last_value AS ok FROM ${S}.embedder_state s, ${S}.embed_managed_batch_seq q`);
        assert.equal(synced.ok, true, "the superseded tick is not counted as one that never finished");

        const next = await tick("batch", { fp: "fp-new" });
        assert.equal(next.code, 1404, "the new loops call at once, with no 1599 for the superseded tick");
        assert.equal(next.picked, 1);
        assert.equal(next.marked, 1, "and they mark the oversized fact");
    });

    it("a reset before the tick's other writes supersedes them too: no 1599 for a missing tick, no dimension configError", async () => {
        await seed([["sup/b", "A fact."]]);
        const gap = () => pool.query(`SELECT nextval('${S}.embed_managed_batch_seq')`);
        assert.deepEqual(await tickAcrossReset({ old: "fp-gap", afterReset: gap }), { lane: "batch", skipped: "superseded" });
        let st = await state();
        assert.equal(st.last_error_code, null, "the gap is not recorded for the new loops");
        assert.equal(st.paused, false);

        assert.deepEqual(await tickAcrossReset({ old: "fp-dim", dim: 3 }), { lane: "batch", skipped: "superseded" });
        st = await state();
        assert.equal(st.config_error, null, "the old loops' dimension is not reported against the new ones");
        assert.equal(st.paused, false);
        assert.deepEqual(await ledger(), { n: 0, tokens: 0 }, "neither path calls");
    });

    it("a tick of loops that a reset already replaced does nothing: no sequence value, charge or write", async () => {
        await seed([["old/a", "A fact."], ["old/oversized", "y".repeat(9000)]]);
        await pool.query(`SELECT ${S}.embedder_state_reset('fp-new')`);
        const before = await seqs();
        for (const lane of ["batch", "retry"]) {
            assert.deepEqual(await tick(lane, { fp: "fp-old" }), { lane, skipped: "superseded" });
        }
        assert.deepEqual(await seqs(), before);
        assert.deepEqual(await ledger(), { n: 0, tokens: 0 });
        for (const row of await rows()) assert.equal(row.last_embed_error, null, row.key);
        assert.equal((await tick("batch", { fp: "fp-new" })).code, 1404, "the current loops' tick runs");
    });

    it("a restart with unchanged settings supersedes the old loops' tick: the generation names the start", async () => {
        await seed([["gen/a", "A fact the old loops were embedding."]]);
        // A restart, or a switch A -> B -> A, leaves the fingerprint where it was.
        const r = await tickAcrossReset({ old: "fp-same", next: "fp-same" });
        assert.deepEqual(r, { lane: "batch", skipped: "superseded", code: 1404 });
        const st = await state();
        assert.equal(st.paused, false, "the restarted loops are not paused by the old tick");
        assert.equal(st.config_error, null);
        for (const row of await rows()) assert.equal(row.last_embed_error, null, row.key);
        assert.equal((await tick("batch", { fp: "fp-same", gen: st.workflow_generation })).code, 1404,
            "the restarted loops' tick runs");
    });

    const OTHER_ALIAS = { provider: "managed", alias: `${NO_ALIAS}-b`, model: MODEL, dim: 4 };

    // Stands in for the fact store's loop control, so configureEmbedder sees
    // the loop state a test sets and starts no durable loops.
    const withLoops = async (running, overrides, fn) => {
        const status = {
            running,
            status: running ? "running" : "stopped",
            loops: ["batch", "retry"].map((name) => ({ name, label: `test-${name}`, running })),
        };
        const patched = { loopStatus: async () => status, startLoops: async () => status, ...overrides };
        Object.assign(factStore, patched);
        try {
            return await fn();
        } finally {
            for (const name of Object.keys(patched)) delete factStore[name];
        }
    };

    // Runs a retry tick of the current loops and holds it after its ai.embed
    // call: another session holds the token ledger, so the tick waits at its
    // charge, before it checks whether it was superseded and writes. `during`
    // reconfigures through the store and may call release() to let the tick
    // finish at a chosen point; otherwise it finishes afterwards.
    const tickHeldAfterCall = async (during) => {
        await pool.query(`SELECT ${S}.embedder_state_reset('fp-held')`);
        const gen = (await state()).workflow_generation;
        await seed([["held/a", "A fact queued for retry."]]);
        await pool.query(`UPDATE ${S}.facts SET last_embed_error = -1, embed_retry_after = NULL`);
        const sessions = rawPool();
        const holder = await sessions.connect();
        const ticker = await sessions.connect();
        let pending;
        try {
            await holder.query("BEGIN");
            await holder.query(`LOCK TABLE ${S}.embedder_token_usage IN EXCLUSIVE MODE`);
            const { rows: [{ pid }] } = await ticker.query("SELECT pg_backend_pid() AS pid");
            let settled = false;
            pending = tick("retry", { client: ticker, fp: "fp-held", gen }).finally(() => { settled = true; });
            await pollUntil(async () => settled || (await pool.query(
                `SELECT wait_event = 'relation' AS waiting FROM pg_stat_activity WHERE pid = $1`, [pid])).rows[0]?.waiting,
            { label: "the tick waits on the token ledger", timeoutMs: 60_000, everyMs: 50 });
            assert.equal(settled, false, "the tick was held after its call");
            let released = false;
            const release = async () => {
                if (!released) {
                    released = true;
                    await holder.query("COMMIT");
                }
                return pending;
            };
            await during(release);
            return await release();
        } finally {
            await holder.query("ROLLBACK").catch(() => {});
            await pending?.catch(() => {});
            holder.release();
            ticker.release();
            await sessions.end();
        }
    };

    it("reconfiguring running loops supersedes a tick that finishes while they are being cancelled", async () => {
        let cancelled = false;
        const r = await tickHeldAfterCall((release) => withLoops(true, {
            cancelAllLoops: async () => { cancelled = true; await release(); },
        }, () => store.configureEmbedder(OTHER_ALIAS)));
        assert.ok(cancelled, "the running loops were restarted");
        assert.deepEqual(r, { lane: "retry", skipped: "superseded", code: 1404 });
        for (const row of await rows()) assert.equal(row.last_embed_error, -1, `${row.key} stays queued for the new alias`);
    });

    it("configuring a stopped embedder supersedes a tick still inside its call", async () => {
        const r = await tickHeldAfterCall(() => withLoops(false, {}, () => store.configureEmbedder(OTHER_ALIAS)));
        assert.deepEqual(r, { lane: "retry", skipped: "superseded", code: 1404 });
        for (const row of await rows()) assert.equal(row.last_embed_error, -1, `${row.key} stays queued for the new alias`);
    });

    it("staging a config with restartIfRunning: false leaves the running loops current", async () => {
        await pool.query(`SELECT ${S}.embedder_state_reset('fp-staged')`);
        const gen = (await state()).workflow_generation;
        await seed([["staged/a", "A fact for the running loops."]]);
        await withLoops(true, {}, () => store.configureEmbedder(OTHER_ALIAS, { restartIfRunning: false }));
        const r = await tick("batch", { fp: "fp-staged", gen });
        assert.equal(r.code, 1404, `their next tick still runs: ${JSON.stringify(r)}`);
    });
});

describe.skipIf(!HAS_DB)("embedder failure handling (0015, live loops)", () => {
    const cleanups = [];
    let pool;

    beforeAll(() => { pool = rawPool(); });
    afterAll(async () => {
        for (const fn of cleanups.reverse()) await fn().catch(() => {});
        await pool?.end();
    }, 180_000);

    const freshStore = async (tag, embeddingDim = 4) => {
        const made = await makeStore({ tag, embeddingDim });
        cleanups.push(async () => {
            await made.store.stopEmbedder("suite teardown").catch(() => {});
            await made.store.close();
            await dropSchemaAndGraph(made.schema, made.graph);
        });
        return made;
    };
    const rowOf = async (schema, key) => (await pool.query(
        `SELECT embedding IS NOT NULL AS has_vec, last_embed_error FROM "${schema}".facts WHERE key = $1`, [key])).rows[0];

    // The service's loops tick about once a minute whatever intervalSeconds
    // asks for, so each outcome below is one or two ticks away.
    it.skipIf(!HAS_REAL_EMBED)("a bad key leaves the rows queued; the right key then embeds them", async () => {
        const { store, schema } = await freshStore("ebadkey", REAL_EMBED_DIM);
        await store.storeFact({ key: "bad/1", value: { text: "embedded once the key is fixed" }, shared: true });
        await store.configureEmbedder(realEmbedding({ apiKey: "not-a-valid-key" }));
        await store.startEmbedder({ intervalSeconds: 1, batch: 8 });

        const failed = await pollUntil(async () => {
            const st = await store.embedderStatus();
            return st.lastError?.code === 1401 ? st : null;
        }, { label: "401 recorded", timeoutMs: 360_000, everyMs: 5_000 });
        assert.ok(failed.consecutiveFailures >= 1, "the failed call was counted");
        assert.ok(failed.running, "both loops keep running");
        assert.deepEqual(await rowOf(schema, "bad/1"), { has_vec: false, last_embed_error: null }, "the row is still queued");

        await store.configureEmbedder(realEmbedding());
        await pollUntil(async () => (await rowOf(schema, "bad/1"))?.has_vec, {
            label: "embedded after the key fix", timeoutMs: 360_000, everyMs: 5_000,
        });
        const st = await store.embedderStatus();
        assert.ok(st.lastSuccessAt);
        assert.equal(st.pausedUntil, null);
    }, 900_000);

    it("an unreachable host is a transport failure (1599): the rows wait and both loops keep running", async () => {
        const { store, schema } = await freshStore("eunreach");
        await store.storeFact({ key: "unreach/1", value: { text: "waits for a reachable endpoint" }, shared: true });
        await store.configureEmbedder(syntheticEmbedding());
        await store.startEmbedder({ intervalSeconds: 1, batch: 8 });

        const st = await pollUntil(async () => {
            const s = await store.embedderStatus();
            return s.lastError?.code === 1599 ? s : null;
        }, { label: "transport failure recorded", timeoutMs: 420_000, everyMs: 5_000 });
        assert.ok(st.running && st.loops.every((loop) => loop.running),
            `a failed df.http step must not end the loops: ${st.status}`);
        assert.deepEqual(await rowOf(schema, "unreach/1"), { has_vec: false, last_embed_error: null });
    }, 600_000);

    it("initialize restarts a loop pair started by an older workflow, startEmbedder restarts an older version, and a current pair is left alone", async () => {
        const { store, schema, graph } = await freshStore("eupgrade");
        // The same config object for the store and every boot, so the
        // endpoint (and the fingerprint) match.
        const embedding = syntheticEmbedding();
        await store.configureEmbedder(embedding);
        const started = await store.startEmbedder({ intervalSeconds: 1, batch: 8 });
        const ids = (st) => st.loops.map((loop) => loop.instanceId).join(",");

        // A pair started before 0015 has no fingerprint.
        await pool.query(`UPDATE "${schema}".embedder_state SET workflow_fingerprint = NULL WHERE id = 1`);
        const { HorizonDBFactStore } = await import("../../dist/src/index.js");
        const boot = async () => {
            const s = await HorizonDBFactStore.create({
                connectionString: DB_URL, schema, graphName: graph, registrySchema: `${graph}_registry`,
                embeddingDim: 4, embedding,
            });
            try {
                await s.initialize();
                return await s.embedderStatus();
            } finally {
                await s.close();
            }
        };

        const upgraded = await boot();
        assert.ok(upgraded.running);
        assert.notEqual(ids(upgraded), ids(started), "both loops restarted");
        const { rows: fp } = await pool.query(`SELECT workflow_fingerprint FROM "${schema}".embedder_state`);
        assert.ok(fp[0].workflow_fingerprint, "the restart records a fingerprint");

        const again = await boot();
        assert.equal(ids(again), ids(upgraded), "a matching pair is left alone");

        // A pair whose recorded workflow version is older than this release's.
        await pool.query(`UPDATE "${schema}".embedder_state SET workflow_version = '0011' WHERE id = 1`);
        const restarted = await store.startEmbedder();
        assert.ok(restarted.running);
        assert.notEqual(ids(restarted), ids(again), "startEmbedder restarts an older workflow version");
        const { rows: ver } = await pool.query(
            `SELECT workflow_version = "${schema}".embedder_workflow_version() AS current FROM "${schema}".embedder_state`);
        assert.equal(ver[0].current, true, "the restart records the current version");
        assert.equal(ids(await store.startEmbedder()), ids(restarted), "a current pair is left alone");

        const { rows: live } = await pool.query(
            `SELECT count(*)::int AS n FROM df.instances WHERE label = ANY($1) AND status IN ('pending', 'running')`,
            [[`hz-embed-batch-cron:${schema}`, `hz-embed-retry-cron:${schema}`]]);
        assert.equal(live[0].n, 2, "exactly one live instance per loop");
    }, 300_000);
});
