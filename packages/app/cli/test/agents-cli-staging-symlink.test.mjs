import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AgentPackageValidationError } from "pilotswarm-sdk";
import { buildUploadPayload } from "../src/agents-cli.js";

function makeTempDir(t, prefix = "ps-cli-symlink-") {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

function writeCliManifestPackage(dir, include) {
    fs.mkdirSync(path.join(dir, "agents"), { recursive: true });
    fs.mkdirSync(path.join(dir, "docs"), { recursive: true });
    fs.writeFileSync(path.join(dir, "agents", "probe.agent.md"), [
        "---", "name: probe", "description: fixture agent", "schemaVersion: 1", "version: 1.0.0", "---", "", "Body.",
    ].join("\n"));
    fs.writeFileSync(path.join(dir, "docs", "README.md"), "# docs\n");
    fs.writeFileSync(path.join(dir, "plugin.json"), JSON.stringify({
        name: "cli-symlink-test",
        version: "0.1.0",
        description: "CLI symlink staging test",
        agents: ["agents/probe.agent.md"],
        include,
    }, null, 2));
    return dir;
}

test("buildUploadPayload rejects a manifest entry under a symlinked parent pointing outside", async (t) => {
    const outside = makeTempDir(t, "cli-outside-");
    fs.writeFileSync(path.join(outside, "secret.txt"), "CLI-SECRET\n");

    const pkg = writeCliManifestPackage(makeTempDir(t), ["linked-docs/secret.txt"]);
    fs.symlinkSync(outside, path.join(pkg, "linked-docs"));

    await assert.rejects(
        () => buildUploadPayload(pkg),
        (err) => err instanceof AgentPackageValidationError
            && err.validation.errors.some((e) => e.code === "invalid_layout_path"),
    );
});

test("buildUploadPayload rejects a recursively copied directory containing a symlinked subdir pointing outside", async (t) => {
    const outside = makeTempDir(t, "cli-outside-sub-");
    fs.writeFileSync(path.join(outside, "secret.txt"), "CLI-SUBDIR-SECRET\n");

    const pkg = writeCliManifestPackage(makeTempDir(t), ["docs"]);
    fs.symlinkSync(outside, path.join(pkg, "docs", "sub"));

    await assert.rejects(
        () => buildUploadPayload(pkg),
        (err) => err instanceof AgentPackageValidationError
            && err.validation.errors.some((e) => e.code === "invalid_layout_path"),
    );
});

test("buildUploadPayload positive control: ordinary in-tree manifest layout uploads cleanly", async (t) => {
    const outside = makeTempDir(t, "cli-outside-unlisted-");
    fs.writeFileSync(path.join(outside, "ignore.txt"), "ignore\n");

    const pkg = writeCliManifestPackage(makeTempDir(t), ["docs/README.md"]);
    fs.symlinkSync(outside, path.join(pkg, "unlisted-link"));

    const uploaded = (await buildUploadPayload(pkg)).map((f) => f.path).sort();
    assert.deepEqual(uploaded, [
        "agents/probe.agent.md",
        "docs/README.md",
        "plugin.json",
    ]);
});
