import test from "node:test";
import assert from "node:assert/strict";
import { runScriptNode } from "../../dist/workflow/runner.js";

// A script's callTool returns a tool's ok:false result unless it explicitly selects
// throwOnFailure. allowFailure remains accepted as the inverse legacy spelling.
const run = (source, callTool) => runScriptNode({
    sessionId: "tool-failure",
    node: { id: "read", source, timeoutSeconds: 15 },
    context: { input: null, inputs: {} },
    callTool,
});

const REFUSED = {
    ok: false, status: null,
    error: { code: "IDENTITY_TOOL_NOT_SUPPORTED", message: "IDENTITY_TOOL_NOT_SUPPORTED: ado_rest POST cannot act as you" },
    url: "https://dev.azure.com/o/_apis/wit/workitemsbatch?api-version=7.1", method: "POST",
};

test("a result with ok false is data by default", async () => {
    const result = await run(`
        const refused = await callTool("ado_rest", {});
        await setResult("returned", refused);
    `, async () => REFUSED);
    assert.equal(result.outcome, "returned");
    assert.deepEqual(result.output, REFUSED);
    assert.equal(result.toolCalls[0].ok, true);
});

test("throwOnFailure: true throws, with the tool's message, code, status and result", async () => {
    const result = await run(`
        try { await callTool("ado_rest", {}, { throwOnFailure: true }); await setResult("unexpected", null); }
        catch (error) {
            await setResult("thrown", { message: error.message, code: error.code, status: error.status, result: error.result, isError: error instanceof Error });
        }
    `, async () => REFUSED);
    assert.equal(result.outcome, "thrown");
    assert.deepEqual(result.output, { message: REFUSED.error.message, code: REFUSED.error.code, status: null, result: REFUSED, isError: true });
    assert.equal(result.toolCalls.length, 1);
    assert.equal(result.toolCalls[0].ok, false);
    assert.equal(result.toolCalls[0].error, REFUSED.error.message);
});

test("an uncaught opted-in failure fails the state instead of reading as an empty answer", async () => {
    const result = await run(`
        const batch = await callTool("ado_rest", {}, { throwOnFailure: true });
        await setResult("refreshed", batch.body?.value ?? []);
    `, async () => REFUSED);
    assert.notEqual(result.outcome, "refreshed");
    assert.match(JSON.stringify(result), /IDENTITY_TOOL_NOT_SUPPORTED: ado_rest POST cannot act as you/);
});

test("allowFailure: true returns the failed result to the script", async () => {
    const result = await run(`
        const r = await callTool("ado_rest", {}, { allowFailure: true });
        await setResult("handled", r);
    `, async () => REFUSED);
    assert.equal(result.outcome, "handled");
    assert.deepEqual(result.output, REFUSED);
    assert.equal(result.toolCalls[0].ok, true);
});

test("the message falls back to a string error, the code, the status, then the JSON", async () => {
    const cases = [
        [{ ok: false, error_class: "invalid_args", error: "invalid_args: query is required" }, "invalid_args: query is required", "invalid_args", undefined],
        [{ ok: false, error: { code: "X_CODE" } }, "X_CODE", "X_CODE", undefined],
        [{ ok: false, status: 404, body: { message: "TF-404" } }, "t failed with status 404", undefined, 404],
        [{ ok: false }, "t failed: {\"ok\":false}", undefined, undefined],
    ];
    for (const [answer, message, code, status] of cases) {
        const result = await run(`
            try { await callTool("t", {}, { throwOnFailure: true }); await setResult("unexpected", null); }
            catch (error) { await setResult("thrown", { message: error.message, code: error.code ?? null, status: error.status ?? null }); }
        `, async () => answer);
        assert.equal(result.outcome, "thrown", JSON.stringify(answer));
        assert.deepEqual(result.output, { message, code: code ?? null, status: status ?? null }, JSON.stringify(answer));
    }
});

test("ok true, arrays, strings and objects without ok pass through", async () => {
    const answers = { a: { ok: true, status: 200, body: { value: [1] } }, b: [{ ok: false }], c: "ok: false", d: { value: 1 }, e: { ok: "false" } };
    const result = await run(`
        const out = {};
        for (const name of ["a", "b", "c", "d", "e"]) out[name] = await callTool(name, {});
        await setResult("done", out);
    `, async ({ name }) => answers[name]);
    assert.equal(result.outcome, "done");
    assert.deepEqual(result.output, answers);
});

test("options must be a plain object with boolean allowFailure and throwOnFailure", async () => {
    let calls = 0;
    const result = await run(`
        const problems = [];
        for (const options of [null, [], 1, { allowFailure: "yes" }, { throwOnFailure: "yes" }]) {
            try { await callTool("t", {}, options); problems.push("accepted"); } catch (error) { problems.push(error.name); }
        }
        await setResult("done", problems);
    `, async () => { calls++; return { ok: true }; });
    assert.equal(result.outcome, "done");
    assert.deepEqual(result.output, ["TypeError", "TypeError", "TypeError", "TypeError", "TypeError"]);
    assert.equal(calls, 0);
});
