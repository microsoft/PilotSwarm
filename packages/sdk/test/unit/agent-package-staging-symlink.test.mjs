import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
    packAgentPackage,
    readAgentPackageTarGz,
    stageAgentPackageDir,
    validateAgentPackageDir,
} from "../../dist/agent-package-format.js";
import { prepareAgentPackageDir } from "../../dist/agent-package-service.js";

function makeTempDir(t, prefix = "agent-pkg-symlink-") {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

function writeManifestPackage(dir, overrides = {}) {
    fs.mkdirSync(path.join(dir, "src", "prompts"), { recursive: true });
    fs.mkdirSync(path.join(dir, "kb", "ops"), { recursive: true });
    fs.mkdirSync(path.join(dir, "src", "servers"), { recursive: true });
    fs.mkdirSync(path.join(dir, "docs"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src", "prompts", "triager.agent.md"), [
        "---", "name: triager", "description: Triage agent", "schemaVersion: 1", "version: 1.0.0", "---", "", "You triage.",
    ].join("\n"));
    fs.writeFileSync(path.join(dir, "kb", "ops", "SKILL.md"), [
        "---", "name: ops", "description: Ops skill", "---", "", "Do ops.",
    ].join("\n"));
    fs.writeFileSync(path.join(dir, "src", "mcp.config.json"), JSON.stringify({
        "ticket-api": { command: "node", args: ["./mcp-servers/ticket.js"], tools: ["*"] },
    }));
    fs.writeFileSync(path.join(dir, "src", "servers", "ticket.js"), "export default {};\n");
    fs.writeFileSync(path.join(dir, "src", "worker-tools.js"), "export default { createTools: () => [] };\n");
    fs.writeFileSync(path.join(dir, "docs", "README.md"), "# package\n");
    const manifest = {
        name: "symlink-kit",
        version: "1.0.0",
        description: "Symlink test package",
        agents: ["src/prompts/triager.agent.md"],
        skills: ["kb/ops"],
        mcpConfig: "src/mcp.config.json",
        mcpServers: ["src/servers/ticket.js"],
        tools: "src/worker-tools.js",
        include: ["docs/README.md"],
        ...overrides,
    };
    fs.writeFileSync(path.join(dir, "plugin.json"), JSON.stringify(manifest, null, 2));
    return dir;
}

function writeMinimalWorkflow(dir) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "workflow.yaml"), [
        "apiVersion: pilotswarm.dev/v1",
        "kind: Workflow",
        "metadata:",
        "  name: sample-wf",
        "  version: '1.0.0'",
        "start: done",
        "states:",
        "  done:",
        "    type: terminal",
        "    outcome: succeeded",
    ].join("\n"));
    fs.writeFileSync(path.join(dir, "card.md"), [
        "---",
        "description: Sample workflow",
        "---",
        "",
        "Sample workflow card.",
    ].join("\n"));
}

test("manifest include under a symlinked parent pointing outside is rejected with invalid_layout_path", async (t) => {
    const outside = makeTempDir(t, "outside-");
    fs.writeFileSync(path.join(outside, "secret.txt"), "TOP-SECRET-OUTSIDE-DATA\n");

    const pkg = writeManifestPackage(makeTempDir(t), {
        include: ["linked-docs/secret.txt"],
    });
    fs.symlinkSync(outside, path.join(pkg, "linked-docs"));

    const staged = stageAgentPackageDir(pkg);
    try {
        assert.equal(staged.staged, false, "must not stage when a parent directory is a symlink");
        assert.ok(
            staged.issues.some((i) => i.code === "invalid_layout_path"),
            `expected invalid_layout_path, got ${JSON.stringify(staged.issues)}`,
        );
    } finally {
        staged.cleanup();
    }

    const validation = await validateAgentPackageDir(pkg, { skipSyntaxCheck: true });
    assert.equal(validation.ok, false);
    assert.ok(
        validation.errors.some((e) => e.code === "invalid_layout_path"),
        `expected invalid_layout_path, got ${JSON.stringify(validation.errors)}`,
    );

    const prepared = await prepareAgentPackageDir(pkg, { skipSyntaxCheck: true });
    assert.equal(prepared.ok, false);
    assert.ok(
        prepared.errors.some((e) => e.code === "invalid_layout_path"),
        `expected invalid_layout_path, got ${JSON.stringify(prepared.errors)}`,
    );
});

test("symlinked parent pointing outside is rejected across every manifest layout field", async (t) => {
    const outside = makeTempDir(t, "outside-all-fields-");
    fs.writeFileSync(path.join(outside, "ext.agent.md"), "---\nname: ext\ndescription: x\nschemaVersion: 1\nversion: 1.0.0\n---\nbody\n");
    fs.mkdirSync(path.join(outside, "ext-skill"), { recursive: true });
    fs.writeFileSync(path.join(outside, "ext-skill", "SKILL.md"), "---\nname: ext-skill\ndescription: x\n---\nbody\n");
    fs.writeFileSync(path.join(outside, "mcp.json"), JSON.stringify({ ext: { command: "node", args: ["a.js"], tools: ["*"] } }));
    fs.writeFileSync(path.join(outside, "srv.js"), "export default {};\n");
    fs.writeFileSync(path.join(outside, "tools.js"), "export default { tools: [] };\n");
    writeMinimalWorkflow(path.join(outside, "sample-wf"));

    const cases = [
        { label: "agents", overrides: { agents: ["ext-dir/ext.agent.md"] } },
        { label: "skills", overrides: { skills: ["ext-dir/ext-skill"] } },
        { label: "mcpConfig", overrides: { mcpConfig: "ext-dir/mcp.json" } },
        { label: "mcpServers", overrides: { mcpServers: ["ext-dir/srv.js"] } },
        { label: "tools", overrides: { tools: "ext-dir/tools.js" } },
        { label: "workflows", overrides: { workflows: ["ext-dir/sample-wf"] } },
    ];

    for (const c of cases) {
        const pkg = writeManifestPackage(makeTempDir(t), c.overrides);
        fs.symlinkSync(outside, path.join(pkg, "ext-dir"));
        const staged = stageAgentPackageDir(pkg);
        try {
            assert.equal(staged.staged, false, `${c.label}: must not stage through symlinked parent`);
            assert.ok(
                staged.issues.some((i) => i.code === "invalid_layout_path"),
                `${c.label}: expected invalid_layout_path, got ${JSON.stringify(staged.issues)}`,
            );
        } finally {
            staged.cleanup();
        }
    }
});

test("direct symlinked file or directory listed in manifest pointing outside is rejected with invalid_layout_path", async (t) => {
    const outside = makeTempDir(t, "outside-direct-");
    fs.writeFileSync(path.join(outside, "secret.txt"), "DIRECT-SECRET\n");
    fs.mkdirSync(path.join(outside, "ext-skill"), { recursive: true });
    fs.writeFileSync(path.join(outside, "ext-skill", "SKILL.md"), "---\nname: ext\ndescription: d\n---\nbody\n");

    const filePkg = writeManifestPackage(makeTempDir(t), { include: ["docs/secret.txt"] });
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(filePkg, "docs", "secret.txt"));
    const vFile = await validateAgentPackageDir(filePkg, { skipSyntaxCheck: true });
    assert.equal(vFile.ok, false);
    assert.ok(vFile.errors.some((e) => e.code === "invalid_layout_path"), JSON.stringify(vFile.errors));

    const dirPkg = writeManifestPackage(makeTempDir(t), { skills: ["kb/ext-skill"] });
    fs.symlinkSync(path.join(outside, "ext-skill"), path.join(dirPkg, "kb", "ext-skill"));
    const vDir = await validateAgentPackageDir(dirPkg, { skipSyntaxCheck: true });
    assert.equal(vDir.ok, false);
    assert.ok(vDir.errors.some((e) => e.code === "invalid_layout_path"), JSON.stringify(vDir.errors));
});

test("recursively copied directory with a symlinked subdirectory pointing outside is rejected with invalid_layout_path", async (t) => {
    const outside = makeTempDir(t, "outside-subdir-");
    fs.writeFileSync(path.join(outside, "secret.txt"), "NESTED-OUTSIDE-SECRET\n");

    const pkg = writeManifestPackage(makeTempDir(t), { include: ["docs"] });
    fs.mkdirSync(path.join(pkg, "docs", "nested"), { recursive: true });
    fs.symlinkSync(outside, path.join(pkg, "docs", "nested", "escape-dir"));

    const staged = stageAgentPackageDir(pkg);
    try {
        assert.equal(staged.staged, false, "must reject directory containing symlinked subdir");
        assert.ok(
            staged.issues.some((i) => i.code === "invalid_layout_path"),
            `expected invalid_layout_path, got ${JSON.stringify(staged.issues)}`,
        );
    } finally {
        staged.cleanup();
    }

    const prepared = await prepareAgentPackageDir(pkg, { skipSyntaxCheck: true });
    assert.equal(prepared.ok, false);
    assert.ok(prepared.errors.some((e) => e.code === "invalid_layout_path"), JSON.stringify(prepared.errors));
});

test("recursively copied skill directory with a symlinked file pointing outside is rejected with invalid_layout_path", async (t) => {
    const outside = makeTempDir(t, "outside-file-in-dir-");
    fs.writeFileSync(path.join(outside, "secret.txt"), "SKILL-DIR-OUTSIDE-SECRET\n");

    const pkg = writeManifestPackage(makeTempDir(t));
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(pkg, "kb", "ops", "leak.txt"));

    const validation = await validateAgentPackageDir(pkg, { skipSyntaxCheck: true });
    assert.equal(validation.ok, false);
    assert.ok(validation.errors.some((e) => e.code === "invalid_layout_path"), JSON.stringify(validation.errors));
});

test("in-tree symlinks in a listed path or inside a copied directory are rejected with invalid_layout_path", async (t) => {
    const parentPkg = writeManifestPackage(makeTempDir(t), { include: ["alias-docs/README.md"] });
    fs.symlinkSync(path.join(parentPkg, "docs"), path.join(parentPkg, "alias-docs"));
    const vParent = await validateAgentPackageDir(parentPkg, { skipSyntaxCheck: true });
    assert.equal(vParent.ok, false);
    assert.ok(vParent.errors.some((e) => e.code === "invalid_layout_path"), JSON.stringify(vParent.errors));

    const nestedPkg = writeManifestPackage(makeTempDir(t), { include: ["docs"] });
    fs.symlinkSync(path.join(nestedPkg, "docs", "README.md"), path.join(nestedPkg, "docs", "copy.md"));
    const vNested = await validateAgentPackageDir(nestedPkg, { skipSyntaxCheck: true });
    assert.equal(vNested.ok, false);
    assert.ok(vNested.errors.some((e) => e.code === "invalid_layout_path"), JSON.stringify(vNested.errors));
});

test("dangling symlinks in a listed path or copied directory fail with invalid_layout_path (no existence oracle)", async (t) => {
    const parentPkg = writeManifestPackage(makeTempDir(t), { include: ["broken-dir/missing.txt"] });
    fs.symlinkSync("/nonexistent/outside/path-that-does-not-exist", path.join(parentPkg, "broken-dir"));
    const vParent = await validateAgentPackageDir(parentPkg, { skipSyntaxCheck: true });
    assert.equal(vParent.ok, false);
    assert.ok(vParent.errors.some((e) => e.code === "invalid_layout_path"), JSON.stringify(vParent.errors));

    const nestedPkg = writeManifestPackage(makeTempDir(t), { include: ["docs"] });
    fs.symlinkSync("/nonexistent/outside/dangling", path.join(nestedPkg, "docs", "dangling-link"));
    const vNested = await validateAgentPackageDir(nestedPkg, { skipSyntaxCheck: true });
    assert.equal(vNested.ok, false);
    assert.ok(vNested.errors.some((e) => e.code === "invalid_layout_path"), JSON.stringify(vNested.errors));
});

test("auto-staged CHANGELOG.md symlink pointing outside or dangling is rejected with invalid_layout_path", async (t) => {
    const outside = makeTempDir(t, "outside-changelog-");
    fs.writeFileSync(path.join(outside, "secret.txt"), "CHANGELOG-SECRET\n");

    const livePkg = writeManifestPackage(makeTempDir(t));
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(livePkg, "CHANGELOG.md"));
    const vLive = await validateAgentPackageDir(livePkg, { skipSyntaxCheck: true });
    assert.equal(vLive.ok, false);
    assert.ok(vLive.errors.some((e) => e.code === "invalid_layout_path"), JSON.stringify(vLive.errors));

    const danglingPkg = writeManifestPackage(makeTempDir(t));
    fs.symlinkSync("/nonexistent/outside/CHANGELOG.md", path.join(danglingPkg, "CHANGELOG.md"));
    const vDangling = await validateAgentPackageDir(danglingPkg, { skipSyntaxCheck: true });
    assert.equal(vDangling.ok, false);
    assert.ok(vDangling.errors.some((e) => e.code === "invalid_layout_path"), JSON.stringify(vDangling.errors));
});

test("symlinked plugin.json pointing outside is rejected with symlink before reading target", async (t) => {
    const outside = makeTempDir(t, "outside-manifest-");
    fs.writeFileSync(path.join(outside, "plugin.json"), JSON.stringify({
        name: "symlink-kit",
        version: "1.0.0",
        description: "External manifest",
        agents: ["src/prompts/triager.agent.md"],
    }));

    const pkg = writeManifestPackage(makeTempDir(t));
    fs.rmSync(path.join(pkg, "plugin.json"));
    fs.symlinkSync(path.join(outside, "plugin.json"), path.join(pkg, "plugin.json"));

    const staged = stageAgentPackageDir(pkg);
    try {
        assert.equal(staged.staged, false);
        assert.ok(staged.issues.some((i) => i.code === "symlink"), JSON.stringify(staged.issues));
    } finally {
        staged.cleanup();
    }

    const validation = await validateAgentPackageDir(pkg, { skipSyntaxCheck: true });
    assert.equal(validation.ok, false);
    assert.ok(validation.errors.some((e) => e.code === "symlink"), JSON.stringify(validation.errors));
});

test("positive control: ordinary in-tree manifest layout (including nested dirs, unlisted sibling symlink, and symlinked rootDir) publishes unchanged", async (t) => {
    const outside = makeTempDir(t, "outside-unlisted-");
    fs.writeFileSync(path.join(outside, "unrelated.txt"), "unlisted\n");

    const pkg = writeManifestPackage(makeTempDir(t), {
        include: ["docs"],
    });
    fs.mkdirSync(path.join(pkg, "docs", "nested", "empty-sub"), { recursive: true });
    fs.writeFileSync(path.join(pkg, "docs", "nested", "guide.md"), "# guide\n");
    fs.writeFileSync(path.join(pkg, "CHANGELOG.md"), "## 1.0.0\n- initial\n");
    // Unlisted sibling symlink outside manifest entries must not break manifest mode.
    fs.symlinkSync(outside, path.join(pkg, "unlisted-link"));

    const prepared = await prepareAgentPackageDir(pkg, { skipSyntaxCheck: true });
    assert.equal(prepared.ok, true, prepared.ok ? "" : JSON.stringify(prepared.errors));
    const names = readAgentPackageTarGz(prepared.packed.targz)
        .map((e) => e.name)
        .filter((n) => !n.endsWith("/"))
        .sort();
    assert.deepEqual(names, [
        ".mcp.json",
        "CHANGELOG.md",
        "agents/triager.agent.md",
        "docs/README.md",
        "docs/nested/guide.md",
        "mcp-servers/ticket.js",
        "plugin.json",
        "skills/ops/SKILL.md",
        "tools/worker-module.js",
    ]);

    // Accessing the same valid package through a symlinked rootDir path (as on macOS /var -> /private/var)
    // must succeed and produce the exact same canonical tar sha256.
    const wrapper = makeTempDir(t, "symlink-root-wrapper-");
    const rootLink = path.join(wrapper, "pkg-link");
    fs.symlinkSync(pkg, rootLink);
    const viaSymlinkRoot = await prepareAgentPackageDir(rootLink, { skipSyntaxCheck: true });
    assert.equal(viaSymlinkRoot.ok, true, viaSymlinkRoot.ok ? "" : JSON.stringify(viaSymlinkRoot.errors));
    assert.equal(viaSymlinkRoot.packed.sha256, prepared.packed.sha256);

    const directStaged = stageAgentPackageDir(pkg);
    try {
        assert.equal(directStaged.staged, true);
        assert.equal(packAgentPackage(directStaged.dir).sha256, prepared.packed.sha256);
    } finally {
        directStaged.cleanup();
    }
});
