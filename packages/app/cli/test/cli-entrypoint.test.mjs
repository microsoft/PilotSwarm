import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cliBin = path.resolve(__dirname, "../bin/cli.js");
const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../package.json"), "utf8"));

function runCli(args) {
    return spawnSync(process.execPath, [cliBin, ...args], { encoding: "utf8", timeout: 10_000 });
}

test("pilotswarm --version and -v print package version and exit 0", () => {
    for (const flag of ["--version", "-v"]) {
        const res = runCli([flag]);
        assert.equal(res.status, 0, res.stderr);
        assert.equal(res.stdout.trim(), pkg.version);
    }
});

test("pilotswarm --help, -h, and bare invocation print usage pointing to pilotswarm-web and pilotswarm-mcp", () => {
    for (const args of [[], ["--help"], ["-h"]]) {
        const res = runCli(args);
        assert.equal(res.status, 0, res.stderr);
        assert.match(res.stdout, /pilotswarm auth/);
        assert.match(res.stdout, /pilotswarm agents/);
        assert.match(res.stdout, /pilotswarm-web/);
        assert.match(res.stdout, /pilotswarm-mcp/);
        assert.doesNotMatch(res.stdout, /interactive terminal/i);
    }
});

test("pilotswarm unknown subcommand prints error + usage and exits 1", () => {
    const res = runCli(["bogus-subcommand"]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /Unknown command: bogus-subcommand/);
    assert.match(res.stderr, /pilotswarm-web/);
    assert.match(res.stderr, /pilotswarm-mcp/);
});
