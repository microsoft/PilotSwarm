// §4 Embedder failure handling (migration 0015, #408).
//
// The first suite drives embed_http_prepare / embed_http_apply directly with
// synthetic df.http results ({ ok, status, headers, body }), so every failure
// class runs against the real SQL without a failing endpoint. The second suite
// runs the real durable loops: an unreachable host and a loop pair left over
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
        assert.match(running.workflowVersion, /^0015:(no)?cof$/);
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
