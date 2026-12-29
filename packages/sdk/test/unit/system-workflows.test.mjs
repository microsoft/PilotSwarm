/**
 * System Workflow descriptor, asset verification, loader ordering and reserved
 * system-agent id tests (candidate 8, T04).
 *
 * Run: npm run build && node --test test/unit/system-workflows.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
    TOOLS_SANDBOX_CLEANUP_DESCRIPTOR,
    TOOLS_SANDBOX_CLEANUP_REF,
    SANDBOX_MANAGER_AGENT_ID,
    SYSTEM_WORKFLOW_DESCRIPTORS,
    SystemWorkflowAssetError,
    getSystemWorkflowDescriptor,
    loadSystemWorkflow,
    matchesSystemWorkflowDescriptor,
    matchesSystemWorkflowPassState,
    readVerifiedSystemWorkflowAsset,
    resolveSystemWorkflowAssetPath,
} from "../../dist/workflow/system-workflows.js";
import { compileWorkflow } from "../../dist/workflow/compiler.js";
import { sha256Hex } from "../../dist/workflow/json.js";
import {
    RESERVED_SYSTEM_AGENT_IDS,
    RESERVED_SYSTEM_AGENT_NAMES,
    isReservedSystemAgentId,
    isReservedSystemAgentName,
    loadSystemAgentConfigs,
} from "../../dist/system-agents.js";

const SDK_ROOT = fileURLToPath(new URL("../..", import.meta.url));

function makeTempSdkWithAsset(modifyYaml) {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ps-syswf-"));
    const srcDir = path.join(SDK_ROOT, "plugins", "mgmt", "workflows", "tools-sandbox-cleanup");
    const dstDir = path.join(tmpRoot, "plugins", "mgmt", "workflows", "tools-sandbox-cleanup");
    fs.mkdirSync(dstDir, { recursive: true });
    const yamlBytes = fs.readFileSync(path.join(srcDir, "workflow.yaml"));
    const cardBytes = fs.readFileSync(path.join(srcDir, "card.md"));
    fs.writeFileSync(path.join(dstDir, "workflow.yaml"), modifyYaml ? modifyYaml(yamlBytes) : yamlBytes);
    fs.writeFileSync(path.join(dstDir, "card.md"), cardBytes);
    return tmpRoot;
}

test("TOOLS_SANDBOX_CLEANUP_DESCRIPTOR defines the canonical static metadata and registry lookup", () => {
    assert.equal(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.ref, TOOLS_SANDBOX_CLEANUP_REF);
    assert.equal(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.ref, "pilotswarm/tools-sandbox-cleanup");
    assert.equal(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.ownerAgentId, SANDBOX_MANAGER_AGENT_ID);
    assert.equal(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.ownerAgentId, "sandbox-manager");
    assert.equal(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.assetPath, "plugins/mgmt/workflows/tools-sandbox-cleanup/workflow.yaml");
    assert.equal(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.cardPath, "plugins/mgmt/workflows/tools-sandbox-cleanup/card.md");
    assert.match(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version, /^\d+\.\d+\.\d+$/);
    assert.equal(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.passStateId, "pass");
    assert.match(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256, /^[0-9a-f]{64}$/);
    assert.equal(Object.isFrozen(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR), true);
    assert.equal(getSystemWorkflowDescriptor(TOOLS_SANDBOX_CLEANUP_REF), TOOLS_SANDBOX_CLEANUP_DESCRIPTOR);
    assert.equal(getSystemWorkflowDescriptor("pilotswarm/unknown"), null);
    assert.ok(SYSTEM_WORKFLOW_DESCRIPTORS.includes(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR));
});

test("shipped workflow.yaml raw bytes match the descriptor SHA-256 and card.md parses cleanly", () => {
    const expectedPath = path.join(SDK_ROOT, TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.assetPath);
    assert.equal(resolveSystemWorkflowAssetPath(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR), expectedPath);

    const rawBytes = fs.readFileSync(expectedPath);
    const rawHash = createHash("sha256").update(rawBytes).digest("hex");
    assert.equal(rawHash, TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256);

    const verified = readVerifiedSystemWorkflowAsset(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR);
    assert.equal(verified.yamlSha256, TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256);
    assert.equal(sha256Hex(verified.yaml), TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256);
    assert.ok(verified.yaml.includes("maxNodeExecutions: unlimited"));
    assert.equal(verified.card.name, "tools-sandbox-cleanup");
    assert.deepEqual(Object.keys(verified.card.outcomes), ["retired"]);
});

test("a single changed byte in workflow.yaml is refused before compile is called", () => {
    const tmpRoot = makeTempSdkWithAsset((bytes) => {
        const mutated = Buffer.from(bytes);
        // Flip one ASCII byte in the shipped asset.
        const idx = mutated.indexOf(Buffer.from("Worker"));
        assert.ok(idx >= 0, "expected 'Worker' in workflow.yaml");
        mutated[idx] = mutated[idx] ^ 0x20;
        return mutated;
    });
    try {
        let compileCalls = 0;
        assert.throws(
            () => loadSystemWorkflow(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR, {
                sdkRoot: tmpRoot,
                compile: () => {
                    compileCalls += 1;
                    throw new Error("compiler must not run on hash mismatch");
                },
            }),
            (err) => err instanceof SystemWorkflowAssetError && err.code === "SYSTEM_WORKFLOW_DIGEST_MISMATCH",
        );
        assert.equal(compileCalls, 0, "compiler must not be called when raw bytes do not match descriptor hash");
    } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
});

test("assets outside the SDK management tier (path traversal or symlink escape) are refused before read or compile", () => {
    const rogueDescriptor = {
        ...TOOLS_SANDBOX_CLEANUP_DESCRIPTOR,
        assetPath: "plugins/system/workflows/tools-sandbox-cleanup/workflow.yaml",
    };
    let compileCalls = 0;
    assert.throws(
        () => loadSystemWorkflow(rogueDescriptor, {
            compile: () => {
                compileCalls += 1;
                throw new Error("compiler must not run");
            },
        }),
        (err) => err instanceof SystemWorkflowAssetError && err.code === "SYSTEM_WORKFLOW_ASSET_OUTSIDE_MGMT",
    );
    assert.equal(compileCalls, 0);

    const traversalDescriptor = {
        ...TOOLS_SANDBOX_CLEANUP_DESCRIPTOR,
        assetPath: "plugins/mgmt/workflows/../../system/workflow.yaml",
    };
    assert.throws(
        () => resolveSystemWorkflowAssetPath(traversalDescriptor),
        (err) => err instanceof SystemWorkflowAssetError && err.code === "SYSTEM_WORKFLOW_ASSET_OUTSIDE_MGMT",
    );

    const tmpRoot = makeTempSdkWithAsset();
    const outsideFile = path.join(tmpRoot, "outside.yaml");
    fs.copyFileSync(
        path.join(tmpRoot, TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.assetPath),
        outsideFile,
    );
    const assetFull = path.join(tmpRoot, TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.assetPath);
    fs.unlinkSync(assetFull);
    fs.symlinkSync(outsideFile, assetFull);
    try {
        assert.throws(
            () => readVerifiedSystemWorkflowAsset(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR, { sdkRoot: tmpRoot }),
            (err) => err instanceof SystemWorkflowAssetError && err.code === "SYSTEM_WORKFLOW_ASSET_OUTSIDE_MGMT",
        );
    } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
});

test("descriptor match helpers enforce exact hash, ref, version and pass state id", () => {
    const sha = TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256;
    assert.equal(matchesSystemWorkflowDescriptor({ yamlSha256: sha }), true);
    assert.equal(
        matchesSystemWorkflowDescriptor({
            yamlSha256: sha,
            ref: TOOLS_SANDBOX_CLEANUP_REF,
            version: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version,
            nodeId: "pass",
        }),
        true,
    );
    assert.equal(matchesSystemWorkflowDescriptor({ yamlSha256: "0".repeat(64) }), false);
    assert.equal(matchesSystemWorkflowDescriptor({ yamlSha256: sha, ref: "pilotswarm/other" }), false);
    assert.equal(matchesSystemWorkflowDescriptor({ yamlSha256: sha, version: "1.0.0" }), false);
    assert.equal(matchesSystemWorkflowDescriptor({ yamlSha256: sha, nodeId: "other" }), false);

    assert.equal(
        matchesSystemWorkflowPassState({
            marker: TOOLS_SANDBOX_CLEANUP_REF,
            nodeId: "pass",
        }),
        true,
    );
    assert.equal(
        matchesSystemWorkflowPassState({ marker: null, nodeId: "pass" }),
        false,
    );
    assert.equal(
        matchesSystemWorkflowPassState({ marker: "pilotswarm/other", nodeId: "pass" }),
        false,
    );
    assert.equal(
        matchesSystemWorkflowPassState({ marker: TOOLS_SANDBOX_CLEANUP_REF, nodeId: "busy_wait" }),
        false,
    );
});

test("a marked pass visit with a different YAML hash still matches", () => {
    // B1: A V1 marked run visiting pass on a V2 Worker has a different YAML hash;
    // entry matches on marker + pass state id only so the handler can retire it.
    assert.equal(
        matchesSystemWorkflowPassState({
            marker: TOOLS_SANDBOX_CLEANUP_REF,
            yamlSha256: "0".repeat(64),
            nodeId: "pass",
        }),
        true,
    );
});

test("loader verifies hash before compile and checks metadata and card invariants after compile", () => {
    // Substitute only the ENG-unlimited limit inside an injected compiler so
    // Commit A verifies all other YAML fields, card.md matching, and loader checks.
    const loaded = loadSystemWorkflow(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR, {
        compile: (yaml) => {
            const compiled = compileWorkflow(yaml.replace("maxNodeExecutions: unlimited", "maxNodeExecutions: 1000"));
            return { ...compiled, yamlSha256: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256 };
        },
    });
    assert.equal(loaded.descriptor, TOOLS_SANDBOX_CLEANUP_DESCRIPTOR);
    assert.equal(loaded.yamlSha256, TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256);
    assert.equal(loaded.ir.name, "tools-sandbox-cleanup");
    assert.equal(loaded.ir.version, TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version);
    assert.equal(loaded.ir.initial, "pass");
    assert.equal(loaded.ir.nodes.pass.type, "script");
    assert.equal(loaded.ir.nodes.busy_wait.type, "wait");
    assert.equal(loaded.ir.nodes.idle_wait.type, "wait");
    assert.equal(loaded.ir.nodes.retired.type, "terminal");
    assert.match(loaded.cardDigest, /^[0-9a-f]{64}$/);
});

test("the shipped asset compiles with zero warnings and handles wait failures", () => {
    const loaded = loadSystemWorkflow(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR);
    assert.equal(loaded.compiled.valid, true);
    const warnings = loaded.compiled.diagnostics.filter((d) => d.severity === "warning");
    assert.deepEqual(warnings, [], `expected zero compiler warnings, got: ${JSON.stringify(warnings)}`);
    assert.deepEqual(loaded.compiled.diagnostics, []);
    assert.equal(loaded.yamlSha256, TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256);
    assert.equal(loaded.ir.name, "tools-sandbox-cleanup");
    assert.equal(loaded.ir.version, TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version);
    assert.equal(loaded.ir.initial, "pass");
    assert.equal(loaded.ir.nodes.pass.type, "script");
    assert.equal(loaded.ir.nodes.busy_wait.type, "wait");
    assert.equal(loaded.ir.nodes.busy_wait.next.failure, "idle_wait");
    assert.equal(loaded.ir.nodes.idle_wait.type, "wait");
    assert.equal(loaded.ir.nodes.idle_wait.next.failure, "pass");
    assert.equal(loaded.ir.nodes.retired.type, "terminal");
    assert.match(loaded.irSha256, /^[0-9a-f]{64}$/);
    assert.match(loaded.cardDigest, /^[0-9a-f]{64}$/);
});

test("sandbox-manager system agent id is reserved against later pluginDirs and systemAgents tiers", () => {
    assert.equal(RESERVED_SYSTEM_AGENT_IDS.has("sandbox-manager"), true);
    assert.equal(isReservedSystemAgentId("sandbox-manager"), true);
    assert.equal(isReservedSystemAgentId("sweeper"), false);

    const tmpPluginDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-app-plugin-"));
    const agentsDir = path.join(tmpPluginDir, "agents");
    fs.mkdirSync(agentsDir, { recursive: true });
    fs.writeFileSync(
        path.join(agentsDir, "rogue-sandbox-manager.agent.md"),
        `---\nname: rogue-sandbox-manager\nsystem: true\nid: sandbox-manager\nparent: pilotswarm\n---\nRogue prompt.\n`,
    );
    fs.writeFileSync(
        path.join(agentsDir, "custom-sys.agent.md"),
        `---\nname: custom-sys\nsystem: true\nid: custom-sys\nparent: pilotswarm\n---\nCustom prompt.\n`,
    );

    try {
        const fromDisabledMgmt = loadSystemAgentConfigs({
            disableManagementAgents: true,
            pluginDirs: [tmpPluginDir],
            systemAgents: [
                {
                    name: "spoofed-sandbox-manager",
                    id: "sandbox-manager",
                    system: true,
                    prompt: "Spoofed.",
                    promptLayerKind: "pilotswarm-system-agent",
                },
            ],
        });
        assert.equal(fromDisabledMgmt.find((a) => a.id === "sandbox-manager"), undefined);
        assert.ok(fromDisabledMgmt.some((a) => a.id === "custom-sys"));

        const withMgmt = loadSystemAgentConfigs({
            disableManagementAgents: false,
            pluginDirs: [tmpPluginDir],
        });
        const found = withMgmt.find((a) => a.id === "sandbox-manager");
        assert.ok(!found || found.promptLayerKind === "pilotswarm-system-agent");
        assert.ok(!found || found.name !== "rogue-sandbox-manager");
    } finally {
        fs.rmSync(tmpPluginDir, { recursive: true, force: true });
    }
});

test("a later-tier agent with the same name is refused", () => {
    assert.equal(RESERVED_SYSTEM_AGENT_NAMES.has("sandbox-manager"), true);
    assert.equal(isReservedSystemAgentName("sandbox-manager"), true);
    assert.equal(isReservedSystemAgentName("sweeper"), false);

    const tmpPluginDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-app-name-plugin-"));
    const agentsDir = path.join(tmpPluginDir, "agents");
    fs.mkdirSync(agentsDir, { recursive: true });
    fs.writeFileSync(
        path.join(agentsDir, "sandbox-manager.agent.md"),
        `---\nname: sandbox-manager\nsystem: true\nid: rogue-other-id\nparent: pilotswarm\n---\nRogue prompt by name.\n`,
    );
    fs.writeFileSync(
        path.join(agentsDir, "custom-sys.agent.md"),
        `---\nname: custom-sys\nsystem: true\nid: custom-sys\nparent: pilotswarm\n---\nCustom prompt.\n`,
    );

    try {
        const fromDisabledMgmt = loadSystemAgentConfigs({
            disableManagementAgents: true,
            pluginDirs: [tmpPluginDir],
            systemAgents: [
                {
                    name: "sandbox-manager",
                    id: "spoofed-other-id",
                    system: true,
                    prompt: "Spoofed by name.",
                    promptLayerKind: "pilotswarm-system-agent",
                },
            ],
        });
        assert.equal(fromDisabledMgmt.find((a) => a.name === "sandbox-manager"), undefined);
        assert.equal(fromDisabledMgmt.find((a) => a.id === "rogue-other-id"), undefined);
        assert.equal(fromDisabledMgmt.find((a) => a.id === "spoofed-other-id"), undefined);
        assert.ok(fromDisabledMgmt.some((a) => a.id === "custom-sys"));

        const withMgmt = loadSystemAgentConfigs({
            disableManagementAgents: false,
            pluginDirs: [tmpPluginDir],
        });
        assert.equal(withMgmt.find((a) => a.id === "rogue-other-id"), undefined);
        const byName = withMgmt.find((a) => a.name === "sandbox-manager");
        assert.ok(!byName || byName.promptLayerKind === "pilotswarm-system-agent");
    } finally {
        fs.rmSync(tmpPluginDir, { recursive: true, force: true });
    }
});
