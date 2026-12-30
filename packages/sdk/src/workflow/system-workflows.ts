import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compileWorkflow, type WorkflowCompileResult, type WorkflowIR } from "./compiler.js";
import { sha256Hex } from "./json.js";
import {
    parseWorkflowCard,
    workflowCardDigest,
    workflowCardInterface,
    workflowCardMismatches,
    type WorkflowCard,
} from "./package-card.js";

const __workflowDir = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_SDK_ROOT = path.resolve(__workflowDir, "..", "..");

export const TOOLS_SANDBOX_CLEANUP_REF = "pilotswarm/tools-sandbox-cleanup" as const;
export const SANDBOX_MANAGER_AGENT_ID = "sandbox-manager" as const;

export interface SystemWorkflowDescriptor {
    readonly ref: string;
    readonly ownerAgentId: string;
    /** Package-relative path under packages/sdk/plugins/mgmt/workflows/. */
    readonly assetPath: string;
    /** Package-relative path to card.md under packages/sdk/plugins/mgmt/workflows/. */
    readonly cardPath: string;
    /**
     * Lowercase hex SHA-256 of the raw file bytes of `packages/sdk/<assetPath>`
     * (computed via `createHash("sha256").update(fs.readFileSync(assetPath)).digest("hex")`).
     * Because the shipped YAML is UTF-8 LF text, this equals `sha256Hex(yaml)` in the compiler.
     */
    readonly sha256: string;
    readonly version: string;
    readonly passStateId: string;
}

export const TOOLS_SANDBOX_CLEANUP_DESCRIPTOR: SystemWorkflowDescriptor = Object.freeze({
    ref: TOOLS_SANDBOX_CLEANUP_REF,
    ownerAgentId: SANDBOX_MANAGER_AGENT_ID,
    assetPath: "plugins/mgmt/workflows/tools-sandbox-cleanup/workflow.yaml",
    cardPath: "plugins/mgmt/workflows/tools-sandbox-cleanup/card.md",
    // Raw file bytes SHA-256 of packages/sdk/plugins/mgmt/workflows/tools-sandbox-cleanup/workflow.yaml (1,146 bytes).
    sha256: "412262c28445e6d74b83094d0636795f7f8981a641928d3094af26caea1712c2",
    version: "1.0.1",
    passStateId: "pass",
});

export const SYSTEM_WORKFLOW_DESCRIPTORS: readonly SystemWorkflowDescriptor[] = Object.freeze([
    TOOLS_SANDBOX_CLEANUP_DESCRIPTOR,
]);

export type SystemWorkflowAssetErrorCode =
    | "SYSTEM_WORKFLOW_ASSET_MISSING"
    | "SYSTEM_WORKFLOW_ASSET_OUTSIDE_MGMT"
    | "SYSTEM_WORKFLOW_DIGEST_MISMATCH"
    | "SYSTEM_WORKFLOW_CARD_INVALID"
    | "SYSTEM_WORKFLOW_COMPILE_FAILED"
    | "SYSTEM_WORKFLOW_METADATA_MISMATCH";

export class SystemWorkflowAssetError extends Error {
    readonly code: SystemWorkflowAssetErrorCode;
    readonly ref: string;
    readonly details?: Record<string, unknown>;

    constructor(
        code: SystemWorkflowAssetErrorCode,
        ref: string,
        message: string,
        details?: Record<string, unknown>,
    ) {
        super(message);
        this.name = "SystemWorkflowAssetError";
        this.code = code;
        this.ref = ref;
        if (details !== undefined) this.details = details;
    }
}

export interface VerifiedSystemWorkflowAsset {
    readonly descriptor: SystemWorkflowDescriptor;
    readonly assetPath: string;
    readonly cardPath: string;
    readonly yamlBytes: Buffer;
    readonly yaml: string;
    readonly yamlSha256: string;
    readonly cardSource: string;
    readonly card: WorkflowCard;
}

export interface LoadedSystemWorkflow extends VerifiedSystemWorkflowAsset {
    readonly compiled: WorkflowCompileResult;
    readonly ir: WorkflowIR;
    readonly irSha256: string;
    readonly cardDigest: string;
}

export function sha256RawBytes(bytes: Uint8Array): string {
    return createHash("sha256").update(bytes).digest("hex");
}

export function getSystemWorkflowDescriptor(ref: string | null | undefined): SystemWorkflowDescriptor | null {
    if (typeof ref !== "string") return null;
    return SYSTEM_WORKFLOW_DESCRIPTORS.find((descriptor) => descriptor.ref === ref) ?? null;
}

export function matchesSystemWorkflowDescriptor(
    candidate: {
        yamlSha256: string | null | undefined;
        ref?: string | null;
        version?: string | null;
        nodeId?: string | null;
    },
    descriptor: SystemWorkflowDescriptor = TOOLS_SANDBOX_CLEANUP_DESCRIPTOR,
): boolean {
    if (candidate.yamlSha256 !== descriptor.sha256) return false;
    if (candidate.ref !== undefined && candidate.ref !== descriptor.ref) return false;
    if (candidate.version !== undefined && candidate.version !== descriptor.version) return false;
    if (candidate.nodeId !== undefined && candidate.nodeId !== descriptor.passStateId) return false;
    return true;
}

export interface SystemWorkflowStartOption {
    readonly ref: string;
    readonly version: string;
    readonly yamlSha256: string;
    readonly managerLifetimeId: string;
    /** Optional expected monotonic generation (`control.run_generation + 1`) verified under Lock #1. */
    readonly expectedGeneration?: number;
}

/**
 * True ONLY when a trusted internal start option is present, has a non-empty
 * manager lifetime id, resolves to a known SDK system workflow descriptor, and
 * BOTH the option and the candidate definition match that descriptor.
 */
export function isTrustedSystemWorkflowStart(
    systemStart: SystemWorkflowStartOption | null | undefined,
    candidate: {
        readonly yamlSha256: string | null | undefined;
        readonly version?: string | null;
    },
): boolean {
    if (!systemStart || typeof systemStart !== "object") return false;
    if (typeof systemStart.managerLifetimeId !== "string" || !systemStart.managerLifetimeId.trim()) return false;
    if (
        systemStart.expectedGeneration !== undefined
        && (!Number.isSafeInteger(systemStart.expectedGeneration) || systemStart.expectedGeneration < 1)
    ) {
        return false;
    }
    const descriptor = getSystemWorkflowDescriptor(systemStart.ref);
    if (!descriptor) return false;
    if (!matchesSystemWorkflowDescriptor({
        yamlSha256: systemStart.yamlSha256,
        ref: systemStart.ref,
        version: systemStart.version,
    }, descriptor)) {
        return false;
    }
    return matchesSystemWorkflowDescriptor({
        yamlSha256: candidate.yamlSha256,
        ...(candidate.version !== undefined ? { version: candidate.version } : {}),
    }, descriptor);
}

/**
 * Entry predicate for the script-effect path (`runScript` activity): matches on
 * the run's immutable system marker and the descriptor's pass state id only.
 * Does not compare YAML hashes at entry so a V1 marked run visiting `pass` on
 * a V2 Worker still enters the SDK pass handler and can retire; same-version
 * digest verification happens inside the handler.
 */
export function matchesSystemWorkflowPassState(
    candidate: {
        marker: string | null | undefined;
        nodeId: string | null | undefined;
    },
    descriptor: SystemWorkflowDescriptor = TOOLS_SANDBOX_CLEANUP_DESCRIPTOR,
): boolean {
    return (
        candidate.marker === descriptor.ref
        && candidate.nodeId === descriptor.passStateId
    );
}

function assertInsideDirectory(rootDir: string, candidatePath: string, ref: string): void {
    const rel = path.relative(rootDir, candidatePath);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
        throw new SystemWorkflowAssetError(
            "SYSTEM_WORKFLOW_ASSET_OUTSIDE_MGMT",
            ref,
            `System workflow "${ref}" asset path escapes the SDK management workflows tier: ${candidatePath}`,
            { rootDir, candidatePath },
        );
    }
}

function resolveManagementWorkflowPath(sdkRoot: string, relativePath: string, ref: string): string {
    if (!relativePath || path.isAbsolute(relativePath)) {
        throw new SystemWorkflowAssetError(
            "SYSTEM_WORKFLOW_ASSET_OUTSIDE_MGMT",
            ref,
            `System workflow "${ref}" asset path must be relative to the SDK root: ${relativePath}`,
            { relativePath },
        );
    }
    const mgmtWorkflowsRoot = path.resolve(sdkRoot, "plugins", "mgmt", "workflows");
    const resolved = path.resolve(sdkRoot, relativePath);
    assertInsideDirectory(mgmtWorkflowsRoot, resolved, ref);
    return resolved;
}

function readContainedFileBytes(sdkRoot: string, relativePath: string, ref: string): { path: string; bytes: Buffer } {
    const resolved = resolveManagementWorkflowPath(sdkRoot, relativePath, ref);
    const mgmtWorkflowsRoot = path.resolve(sdkRoot, "plugins", "mgmt", "workflows");
    let mgmtReal: string;
    let fileReal: string;
    try {
        mgmtReal = fs.realpathSync(mgmtWorkflowsRoot);
        fileReal = fs.realpathSync(resolved);
    } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code === "ENOENT") {
            throw new SystemWorkflowAssetError(
                "SYSTEM_WORKFLOW_ASSET_MISSING",
                ref,
                `System workflow "${ref}" asset is missing at ${resolved}`,
                { assetPath: resolved },
            );
        }
        throw error;
    }
    assertInsideDirectory(mgmtReal, fileReal, ref);
    return { path: resolved, bytes: fs.readFileSync(fileReal) };
}

export function resolveSystemWorkflowAssetPath(
    descriptor: SystemWorkflowDescriptor = TOOLS_SANDBOX_CLEANUP_DESCRIPTOR,
    options?: { sdkRoot?: string },
): string {
    const sdkRoot = path.resolve(options?.sdkRoot ?? DEFAULT_SDK_ROOT);
    return resolveManagementWorkflowPath(sdkRoot, descriptor.assetPath, descriptor.ref);
}

/**
 * Read the system workflow asset from the SDK management tier and verify the
 * raw-byte SHA-256 against the static descriptor BEFORE any compilation occurs.
 */
export function readVerifiedSystemWorkflowAsset(
    descriptor: SystemWorkflowDescriptor = TOOLS_SANDBOX_CLEANUP_DESCRIPTOR,
    options?: { sdkRoot?: string },
): VerifiedSystemWorkflowAsset {
    const sdkRoot = path.resolve(options?.sdkRoot ?? DEFAULT_SDK_ROOT);
    const { path: assetPath, bytes: yamlBytes } = readContainedFileBytes(sdkRoot, descriptor.assetPath, descriptor.ref);
    const actualSha256 = sha256RawBytes(yamlBytes);
    if (actualSha256 !== descriptor.sha256) {
        throw new SystemWorkflowAssetError(
            "SYSTEM_WORKFLOW_DIGEST_MISMATCH",
            descriptor.ref,
            `System workflow "${descriptor.ref}" SHA-256 mismatch: expected ${descriptor.sha256}, got ${actualSha256}`,
            { expectedSha256: descriptor.sha256, actualSha256, assetPath },
        );
    }

    const yaml = yamlBytes.toString("utf8");
    if (!Buffer.from(yaml, "utf8").equals(yamlBytes) || sha256Hex(yaml) !== descriptor.sha256) {
        throw new SystemWorkflowAssetError(
            "SYSTEM_WORKFLOW_DIGEST_MISMATCH",
            descriptor.ref,
            `System workflow "${descriptor.ref}" asset is not canonical UTF-8 matching ${descriptor.sha256}`,
            { expectedSha256: descriptor.sha256, assetPath },
        );
    }

    const { path: cardPath, bytes: cardBytes } = readContainedFileBytes(sdkRoot, descriptor.cardPath, descriptor.ref);
    const cardSource = cardBytes.toString("utf8");
    const parsedCard = parseWorkflowCard(cardSource);
    if (!parsedCard.card || parsedCard.problems.length > 0) {
        throw new SystemWorkflowAssetError(
            "SYSTEM_WORKFLOW_CARD_INVALID",
            descriptor.ref,
            `System workflow "${descriptor.ref}" card.md is invalid: ${parsedCard.problems.join("; ")}`,
            { cardPath, problems: parsedCard.problems },
        );
    }

    return {
        descriptor,
        assetPath,
        cardPath,
        yamlBytes,
        yaml,
        yamlSha256: actualSha256,
        cardSource,
        card: parsedCard.card,
    };
}

/**
 * Load a locked system workflow from the SDK management tier:
 *   1. Verify path containment and raw-byte SHA-256 against the descriptor.
 *   2. Compile the verified YAML and check descriptor/card invariants.
 * A hash mismatch is always refused before the compiler is called.
 */
export function loadSystemWorkflow(
    descriptor: SystemWorkflowDescriptor = TOOLS_SANDBOX_CLEANUP_DESCRIPTOR,
    options?: {
        sdkRoot?: string;
        compile?: (yaml: string) => WorkflowCompileResult;
    },
): LoadedSystemWorkflow {
    const asset = readVerifiedSystemWorkflowAsset(descriptor, options);
    const compile = options?.compile ?? compileWorkflow;
    const compiled = compile(asset.yaml);
    if (!compiled.valid || !compiled.ir || !compiled.irSha256) {
        const errors = compiled.diagnostics
            .filter((d) => d.severity === "error")
            .map((d) => `${d.code} at ${d.path}: ${d.message}`);
        throw new SystemWorkflowAssetError(
            "SYSTEM_WORKFLOW_COMPILE_FAILED",
            descriptor.ref,
            `System workflow "${descriptor.ref}" failed to compile: ${errors.join("; ") || "unknown compile error"}`,
            { diagnostics: compiled.diagnostics },
        );
    }

    if (compiled.yamlSha256 !== descriptor.sha256) {
        throw new SystemWorkflowAssetError(
            "SYSTEM_WORKFLOW_DIGEST_MISMATCH",
            descriptor.ref,
            `System workflow "${descriptor.ref}" compiled YAML SHA-256 mismatch: expected ${descriptor.sha256}, got ${compiled.yamlSha256}`,
            { expectedSha256: descriptor.sha256, actualSha256: compiled.yamlSha256 },
        );
    }

    if (compiled.version !== descriptor.version) {
        throw new SystemWorkflowAssetError(
            "SYSTEM_WORKFLOW_METADATA_MISMATCH",
            descriptor.ref,
            `System workflow "${descriptor.ref}" version mismatch: expected ${descriptor.version}, got ${String(compiled.version)}`,
            { expectedVersion: descriptor.version, actualVersion: compiled.version },
        );
    }

    const passNode = compiled.ir.nodes[descriptor.passStateId];
    if (!passNode || passNode.type !== "script") {
        throw new SystemWorkflowAssetError(
            "SYSTEM_WORKFLOW_METADATA_MISMATCH",
            descriptor.ref,
            `System workflow "${descriptor.ref}" pass state "${descriptor.passStateId}" must be a script state`,
            { passStateId: descriptor.passStateId, actualType: passNode?.type ?? null },
        );
    }

    const cardProblems = workflowCardMismatches(asset.card, compiled.ir);
    if (cardProblems.length > 0) {
        throw new SystemWorkflowAssetError(
            "SYSTEM_WORKFLOW_CARD_INVALID",
            descriptor.ref,
            `System workflow "${descriptor.ref}" card.md does not match compiled IR: ${cardProblems.join("; ")}`,
            { cardPath: asset.cardPath, problems: cardProblems },
        );
    }

    const cardDigest = workflowCardDigest(asset.card, workflowCardInterface(compiled.ir));
    return {
        ...asset,
        compiled,
        ir: compiled.ir,
        irSha256: compiled.irSha256,
        cardDigest,
    };
}
