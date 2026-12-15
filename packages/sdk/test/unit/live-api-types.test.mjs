import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";

test("the published API declaration supports typed live subscriptions and reads", () => {
    const file = fileURLToPath(new URL("../fixtures/live-api-consumer.mts", import.meta.url));
    const program = ts.createProgram([file], {
        noEmit: true, strict: true, skipLibCheck: true,
        target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext,
    });

    const diagnostics = ts.getPreEmitDiagnostics(program);
    assert.equal(diagnostics.length, 0, diagnostics.map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n")).join("\n"));
});

test("all published webhook transport methods have checked wire-only inputs and outputs", () => {
    const file = fileURLToPath(new URL("../fixtures/webhook-api-consumer.mts", import.meta.url));
    const program = ts.createProgram([file], {
        noEmit: true, strict: true, skipLibCheck: true,
        target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext,
    });
    const diagnostics = ts.getPreEmitDiagnostics(program);
    assert.equal(diagnostics.length, 0, diagnostics.map(d => ts.flattenDiagnosticMessageText(d.messageText, "\n")).join("\n"));
});

test("the actual packed SDK supports a TypeScript webhook API consumer", t => {
    const sdk = fileURLToPath(new URL("../../", import.meta.url));
    const dir = path.join(sdk, "test", "fixtures", `.packed-api-${randomUUID()}`);
    mkdirSync(path.join(dir, "node_modules", "pilotswarm-sdk"), { recursive: true });
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({
        name: "packed-webhook-api-consumer", private: true, type: "module",
    }));
    const packed = spawnSync(process.platform === "win32" ? "npm.cmd" : "npm",
        ["pack", "--ignore-scripts", "--json", "--pack-destination", dir], {
            cwd: sdk, encoding: "utf8", shell: process.platform === "win32", maxBuffer: 8_000_000,
        });
    assert.equal(packed.status, 0, packed.stderr);
    const [{ filename }] = JSON.parse(packed.stdout);
    execFileSync("tar", ["-xzf", path.join(dir, filename), "-C", path.join(dir, "node_modules", "pilotswarm-sdk"), "--strip-components=1"]);
    const file = path.join(dir, "consumer.mts");
    writeFileSync(file, `import type { HttpApiTransport, WebhookReceipt } from "pilotswarm-sdk/api";
        declare const api: HttpApiTransport;
        const receipt: Promise<WebhookReceipt> = api.getWebhookReceipt("receipt");
        void receipt;
        `);
    const program = ts.createProgram([file], {
        noEmit: true, strict: true, skipLibCheck: false, target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.NodeNext, types: [],
    });
    const diagnostics = ts.getPreEmitDiagnostics(program);
    assert.equal(diagnostics.length, 0, diagnostics.map(d => ts.flattenDiagnosticMessageText(d.messageText, "\n")).join("\n"));
});
