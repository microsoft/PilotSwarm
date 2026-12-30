/** A script gets the same value from a tool in the sandbox as from a tool on the Worker, also when the value is long. */
import test from "node:test";
import assert from "node:assert/strict";
import { sandboxToolResult, workflowToolResult } from "../../dist/workflow/tool-executor.js";

const MIB = 1024 * 1024;
const noRead = async () => { throw new Error("nothing to read"); };
const ok = (fields) => ({ resultType: "success", textResultForLlm: "text", ...fields });

test("each kind of result has the value that the Worker gives", async () => {
    const image = { data: "aGk=", mimeType: "image/png", type: "image" };
    const shell = [{ type: "shell_exit", exitCode: 2 }];
    for (const [result, value] of [
        ["plain", "plain"],
        [ok(), "text"],
        [ok({ structuredContent: { a: 1 } }), { a: 1 }],
        [ok({ structuredContent: { a: 1 }, binaryResultsForLlm: [image] }), { a: 1 }],
        [ok({ contents: shell, structuredContent: { a: 1 } }), "text"],
        [ok({ binaryResultsForLlm: [image] }), { text: "text", binaryResults: [image] }],
        [ok({ contents: [{ type: "text", text: "x" }] }), { text: "text", contents: [{ type: "text", text: "x" }] }],
    ]) {
        assert.deepEqual(await sandboxToolResult({ result }, noRead), value);
        assert.deepEqual(workflowToolResult(result), value);
    }
    for (const [fields, message] of [[{ error: "broken" }, "broken"], [{}, "text"]]) {
        await assert.rejects(() => sandboxToolResult({ result: ok({ resultType: "failure", ...fields }) }, noRead), { message });
    }
    // A provider can give a value that is no tool result. An exit code or a handle does not change its form.
    assert.deepEqual(await sandboxToolResult({ result: { count: 1 }, exitCode: 0, outputHandle: "h" }, noRead), { count: 1 });
    // The shell cut its own text and kept the full log: the script gets the text of the tool.
    assert.equal(await sandboxToolResult({ result: ok({ contents: shell }), outputHandle: "log" }, noRead), "text");
});

test("a long result is read whole, in pages of any size, or it is an error", async () => {
    const kept = (result) => {
        const bytes = Buffer.from(JSON.stringify(result), "utf8");
        const reads = [];
        return { bytes, reads, answer: { result: { truncated: true, totalBytes: bytes.length, preview: "…" }, outputHandle: "h" },
            read: async (handle, offset, limit) => { reads.push([handle, offset, limit]); return bytes.subarray(offset, offset + Math.min(limit, 100_001)); } };
    };
    // Pages cut characters of three bytes.
    const text = "界".repeat(300_000);
    const long = kept(ok({ textResultForLlm: text }));
    assert.equal(await sandboxToolResult(long.answer, long.read), text);
    assert.equal(long.reads.at(-1)[1] + long.reads.at(-1)[2], long.bytes.length);
    const object = kept(ok({ textResultForLlm: "x".repeat(MIB), structuredContent: { rows: "y".repeat(MIB - 20) } }));
    assert.equal((await sandboxToolResult(object.answer, object.read)).rows.length, MIB - 20);

    await assert.rejects(() => sandboxToolResult(long.answer, async (_handle, offset) => (offset ? new Uint8Array() : long.bytes.subarray(0, 10))),
        /ends after 10 of \d+ bytes/);
    await assert.rejects(() => sandboxToolResult(long.answer, async () => { throw new Error("OUTPUT_EXPIRED"); }), /OUTPUT_EXPIRED/);
    const limit = 16 * MIB;
    const tooLong = { result: { truncated: true, totalBytes: limit + 1, preview: "" }, outputHandle: "h" };
    await assert.rejects(() => sandboxToolResult(tooLong, noRead), /16777217 bytes.*at most 16777216/);
    await assert.rejects(() => sandboxToolResult({ ...tooLong, result: { ...tooLong.result, totalBytes: limit } }, noRead), /nothing to read/);
});
