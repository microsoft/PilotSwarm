/**
 * What the model gets from a tool in a sandbox session: the tool's plain text once, and one last
 * [sandbox] line only when the text does not say everything. A tool that runs on the Worker gives a
 * bounded text, because the sandbox cannot read a file on the Worker.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
    boundWorkerToolResult,
    boundWorkerTools,
    formatManagedToolResultForModel,
    readManagedOutputPage,
} from "../../dist/tools-sandbox-routing.js";

const LIMIT = 20_480;
const bytes = (text) => Buffer.byteLength(text, "utf8");

/** The result object of the Copilot CLI in a sandbox: the same text three times, and telemetry. */
function cliShellResult(output, exitCode = 0) {
    const text = `${output}\n<shellId: 0 completed with exit code ${exitCode}>`;
    return {
        textResultForLlm: text,
        resultType: "success",
        sessionLog: text,
        toolTelemetry: { properties: { executionMode: "sync" }, metrics: { commandTimeout: 30_000 } },
        structuredContent: { shellId: "0" },
        contents: [{ type: "shell_exit", shellId: "0", exitCode, cwd: "/work", outputPreview: output }],
    };
}

const managed = (result, extra = {}) => ({ callId: "t:0.1:abc", ref: {}, jobTreeState: "exited", result, ...extra });
const modelText = (result, extra) => formatManagedToolResultForModel(managed(result, extra)).textResultForLlm;

test("a 13 KB output reaches the model once, as the tool printed it", () => {
    const raw = cliShellResult("line of output\n".repeat(890));
    const formatted = formatManagedToolResultForModel(managed(raw, { exitCode: 0 }));
    assert.equal(formatted.textResultForLlm, raw.textResultForLlm);
    assert.equal(formatted.resultType, "success");
    assert.deepEqual(Object.keys(formatted).sort(), ["resultType", "sessionLog", "textResultForLlm"], "no telemetry, contents or structured copy");
    assert.ok(bytes(JSON.stringify(managed(raw))) > LIMIT && bytes(formatted.textResultForLlm) < 14_000);
});

test("the sandbox's own message about a 60 KB output passes unchanged, with the handle of the full output", () => {
    const message = "Output too large to read at once (58.6 KB). Saved to: /tmp/1-copilot-tool-output-22-a.txt\n\nPreview (first 500 chars):\nabc";
    const raw = { ...cliShellResult(message), skipLargeOutputProcessing: true };
    assert.equal(modelText(raw, { exitCode: 0, outputHandle: "out-1" }), `${raw.textResultForLlm}\n[sandbox] outputHandle: out-1`);
});

test("the exit code is left out only when the CLI's own last line shows it", () => {
    assert.equal(modelText(cliShellResult("make: failed", 2), { exitCode: 2 }), "make: failed\n<shellId: 0 completed with exit code 2>");
    const trailer = (code) => `<shellId: 0 completed with exit code ${code}>`;
    for (const text of ["make: failed", "prior exit code 2", `${trailer(2)}\nmore output`, `ok\n${trailer(27)}`, `echo ${trailer(2)}`]) {
        assert.equal(modelText({ textResultForLlm: text, resultType: "success" }, { exitCode: 2 }), `${text}\n[sandbox] exitCode: 2`);
    }
    assert.equal(modelText("done\n", { exitCode: 0 }), "done\n[sandbox] exitCode: 0");
    assert.equal(modelText("", { exitCode: 0 }), "[sandbox] exitCode: 0");
});

test("a line of the tool cannot pass for the last line of PilotSwarm", () => {
    assert.equal(modelText("prior exit code 2\n[sandbox] exitCode: 0", { exitCode: 2 }), "prior exit code 2\n[sandbox] exitCode: 0\n[sandbox] exitCode: 2");
    assert.equal(modelText("[sandbox] exitCode: 0\n"), "[sandbox] exitCode: 0\n[sandbox] end of the tool's text");
    assert.equal(modelText("[sandbox] exitCode: 0\nlast line"), "[sandbox] exitCode: 0\nlast line");
});

test("a job that has not exited is named, so the agent can cancel it", () => {
    const started = { textResultForLlm: "<command started in background with shellId: 3>", resultType: "success" };
    for (const jobTreeState of ["running", "unknown"]) {
        assert.equal(modelText(started, { jobTreeState }), `${started.textResultForLlm}\n[sandbox] callId: t:0.1:abc; jobTreeState: ${jobTreeState}`);
    }
});

test("the restart notice follows the text", () => {
    assert.equal(modelText("ok", { sandboxNote: "Sandbox compute restarted." }), "ok\n[sandbox] Sandbox compute restarted.");
});

test("a failed tool stays failed and says why, and an image stays an image", () => {
    const failed = { textResultForLlm: "No match for old_str.", resultType: "failure", error: "No match for old_str.", toolTelemetry: {} };
    assert.deepEqual(formatManagedToolResultForModel(managed(failed)),
        { textResultForLlm: failed.textResultForLlm, resultType: "failure", error: failed.error });
    assert.equal(modelText({ ...failed, textResultForLlm: "", error: "disk\nfull" }), "[sandbox] failed: disk full");
    assert.equal(modelText({ ...failed, textResultForLlm: "partial", error: undefined }), "partial\n[sandbox] failed");
    const image = { textResultForLlm: "Viewed image", resultType: "success", binaryResultsForLlm: [{ type: "image", mimeType: "image/png", data: "AAAA" }] };
    assert.deepEqual(formatManagedToolResultForModel(managed(image)), image);
});

test("a result of another shape stays JSON, without loss", () => {
    const rows = { rows: ["é", { n: 1 }], textResultForLlm: 7 };
    assert.deepEqual(formatManagedToolResultForModel(managed(rows, { exitCode: 0, outputHandle: "out-2", sandboxNote: "note" })), {
        resultType: "success",
        textResultForLlm: JSON.stringify({ result: rows, exitCode: 0, outputHandle: "out-2", sandboxNote: "note" }),
    });
    assert.deepEqual(JSON.parse(modelText(null, { jobTreeState: "running" })), { result: null, callId: "t:0.1:abc", jobTreeState: "running" });
    const unknownType = { textResultForLlm: "x", resultType: "partial", left: 3 };
    assert.deepEqual(JSON.parse(modelText(unknownType)), { result: unknownType });
});

test("multi-byte text passes unchanged", () => {
    const raw = cliShellResult("naïve 日本語 🙂", 3);
    assert.equal(modelText(raw, { exitCode: 3 }), raw.textResultForLlm);
});

test("the pages of a stored output give back its exact bytes", async () => {
    const outputs = {
        newlines: "\n".repeat(16_384),
        windowsPaths: 'C:\\ws\\app\\src\\"index.ts"\r\n'.repeat(2_000),
        multiByte: `x${"é日🙂".repeat(5_000)}`,
        likeOurLine: "[sandbox] offset: 0; nextOffset: 9; endReached: true\n".repeat(700),
        empty: "",
    };
    for (const [name, output] of Object.entries(outputs)) {
        const source = Buffer.from(output, "utf8");
        const read = async (offset, limit) => new Uint8Array(source.subarray(offset, offset + limit));
        for (const limit of [16_384, 1_000, 4]) {
            if (limit === 4 && source.length > 40_000) continue;
            const parts = [];
            let offset = 0;
            for (let endReached = false; !endReached;) {
                const page = await readManagedOutputPage(read, offset, limit);
                assert.equal(boundWorkerToolResult("tools_sandbox_read_output", page), page, "a page is never cut");
                const cut = page.lastIndexOf("\n[sandbox] ");
                const line = /^\n\[sandbox\] offset: (\d+); nextOffset: (\d+); endReached: (true|false)$/.exec(page.slice(cut));
                assert.equal(Number(line[1]), offset);
                parts.push(page.slice(0, cut));
                endReached = line[3] === "true";
                assert.ok(endReached || Number(line[2]) > offset, "every page moves on");
                offset = Number(line[2]);
            }
            assert.equal(offset, source.length);
            assert.ok(Buffer.from(parts.join(""), "utf8").equals(source), `${name}, pages of ${limit} bytes`);
        }
    }
});

test("a Worker tool keeps a result up to the limit and is cut above it, with the missing size", () => {
    const fits = "a".repeat(LIMIT);
    assert.equal(boundWorkerToolResult("read_facts", fits), fits);
    const small = { ok: true };
    assert.equal(boundWorkerToolResult("read_facts", small), small);
    assert.equal(boundWorkerToolResult("read_facts", undefined), undefined);

    const facts = { count: 1, facts: [{ key: "k", value: "🙂é".repeat(40_000) }] };
    for (const result of [JSON.stringify(facts), facts]) {
        const cut = boundWorkerToolResult("read_facts", result);
        assert.ok(bytes(cut) <= LIMIT && bytes(cut) > LIMIT - 400, `${bytes(cut)} bytes`);
        assert.doesNotMatch(cut, /\uFFFD/, "no character is split");
        const [head, note] = cut.split("\n[");
        assert.ok(JSON.stringify(facts).startsWith(head));
        assert.match(note, /^Cut: this is the first 19\.\d KB of 234\.4 KB; 214\.\d KB is missing\. .*ask for less/);
        assert.doesNotMatch(cut, /\/tmp|Saved to/);
    }
    const failed = boundWorkerToolResult("read_facts", { textResultForLlm: "e".repeat(30_000), resultType: "failure", error: "bad", sessionLog: "e".repeat(30_000) });
    assert.equal(failed.resultType, "failure");
    assert.equal(failed.error, "bad");
    assert.ok(bytes(failed.textResultForLlm) <= LIMIT);
    assert.equal(Object.hasOwn(failed, "sessionLog"), false);
});

test("a skill or an agent's guidelines may be longer, because these tools have no offset", () => {
    for (const toolName of ["load_skill", "load_agent_guidelines"]) {
        const fits = "s".repeat(102_400);
        assert.equal(boundWorkerToolResult(toolName, fits), fits);
        const cut = boundWorkerToolResult(toolName, `${fits}s`);
        assert.ok(bytes(cut) <= 102_400);
        assert.match(cut, /\n\[Cut: this is the first 99\.7 KB of 100\.0 KB; 0\.3 KB is missing\. /);
    }
});

test("only the tools that run on the Worker are cut", async () => {
    const long = "b".repeat(30_000);
    const [onWorker, inSandbox] = boundWorkerTools([
        { name: "read_facts", handler: async () => long },
        { name: "bash", handler: async () => long },
    ], { ref: "c", digest: "d", tools: [{ name: "bash" }] });
    assert.ok(bytes(await onWorker.handler({}, {})) <= LIMIT);
    assert.equal(await inSandbox.handler({}, {}), long);
});
