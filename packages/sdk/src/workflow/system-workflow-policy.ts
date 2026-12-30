import { systemAgentUUID, systemChildAgentUUID } from "../agent-loader.js";
import { WorkflowStoreError } from "./store-primitives.js";
import {
    SYSTEM_WORKFLOW_DESCRIPTORS,
    getSystemWorkflowDescriptor,
} from "./system-workflows.js";

export const SYSTEM_WORKFLOW_LOCKED = "SYSTEM_WORKFLOW_LOCKED" as const;

export const SYSTEM_WORKFLOW_POLICY_OPERATIONS = Object.freeze([
    "read",
    "start",
    "dispatch",
    "recover",
    "pause",
    "resume",
    "stop",
    "cancel",
    "set_vars",
    "readmit",
    "replace",
    "copy",
    "delete",
    "input",
    "rerun",
    "test",
    "done",
    "raw_command",
    "save_definition",
    "attach_definition",
    "delete_definition",
] as const);

export type SystemWorkflowPolicyOperation = typeof SYSTEM_WORKFLOW_POLICY_OPERATIONS[number];

export const SYSTEM_WORKFLOW_POLICY_ACTOR_KINDS = Object.freeze([
    "manager_ensure",
    "portal_admin",
    "owner_cascade",
    "agent",
    "user",
    "mcp",
    "system",
    "raw_command",
] as const);

export type SystemWorkflowPolicyActorKind = typeof SYSTEM_WORKFLOW_POLICY_ACTOR_KINDS[number];

export type SystemWorkflowPolicyActor =
    | { kind: "manager_ensure"; marker?: string | null; sessionId?: string | null }
    | { kind: "portal_admin"; provider?: string | null; subject?: string | null }
    | { kind: "owner_cascade"; ownerSessionId?: string | null }
    | { kind: "agent"; sessionId?: string | null }
    | { kind: "user"; provider?: string | null; subject?: string | null }
    | { kind: "mcp" }
    | { kind: "system"; name?: string | null }
    | { kind: "raw_command" };

export interface SystemWorkflowPolicyInput {
    marker: string | null | undefined;
    operation: SystemWorkflowPolicyOperation;
    actor: SystemWorkflowPolicyActor | null | undefined;
}

export type SystemWorkflowPolicyDecision =
    | { allowed: true }
    | { allowed: false; code: typeof SYSTEM_WORKFLOW_LOCKED; reason: string };

const MANAGER_ENSURE_ALLOWED: ReadonlySet<SystemWorkflowPolicyOperation> = new Set([
    "read",
    "start",
    "dispatch",
    "recover",
    "attach_definition",
]);

const PORTAL_ADMIN_ALLOWED: ReadonlySet<SystemWorkflowPolicyOperation> = new Set([
    "read",
    "pause",
    "resume",
    "stop",
    "cancel",
]);

const OWNER_CASCADE_ALLOWED: ReadonlySet<SystemWorkflowPolicyOperation> = new Set([
    "read",
    "cancel",
]);

export function normalizeSystemMarker(marker: string | null | undefined): string | null {
    if (typeof marker !== "string") return null;
    const trimmed = marker.trim();
    return trimmed.length > 0 ? trimmed : null;
}

/** Resolve a system marker from a definition's static descriptor ref (never by YAML hash). */
export function systemWorkflowMarkerForDefinitionName(name: string | null | undefined): string | null {
    const normalized = normalizeSystemMarker(name);
    if (!normalized) return null;
    return getSystemWorkflowDescriptor(normalized)?.ref ?? null;
}

function normalizeOwnerAgentIdentity(value: unknown): string {
    return String(value ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}

/** Resolve a system marker from a reserved system-agent owner id (e.g. `sandbox-manager`). */
export function systemWorkflowMarkerForOwnerAgentId(agentId: string | null | undefined): string | null {
    if (typeof agentId !== "string") return null;
    const normalized = normalizeOwnerAgentIdentity(agentId);
    if (!normalized) return null;
    const descriptor = SYSTEM_WORKFLOW_DESCRIPTORS.find(
        (item) => normalizeOwnerAgentIdentity(item.ownerAgentId) === normalized,
    );
    return descriptor?.ref ?? null;
}

export interface SystemWorkflowManagerSessionInfo {
    sessionId?: string | null;
    agentIdentity?: string | null;
    boundAgentName?: string | null;
    agentId?: string | null;
}

/**
 * Single shared check for whether a session is a locked system Workflow's
 * manager agent (e.g. `sandbox-manager`), matching either its normalized
 * agent id/name or its deterministic system session id.
 */
export function isSystemWorkflowManagerSession(
    info: SystemWorkflowManagerSessionInfo | null | undefined,
): boolean {
    if (!info || typeof info !== "object") return false;
    if (
        systemWorkflowMarkerForOwnerAgentId(info.agentIdentity)
        || systemWorkflowMarkerForOwnerAgentId(info.boundAgentName)
        || systemWorkflowMarkerForOwnerAgentId(info.agentId)
    ) {
        return true;
    }
    if (typeof info.sessionId === "string" && info.sessionId.trim()) {
        const sid = info.sessionId.trim();
        const rootId = systemAgentUUID("pilotswarm");
        return SYSTEM_WORKFLOW_DESCRIPTORS.some(
            (descriptor) => sid === systemChildAgentUUID(rootId, descriptor.ownerAgentId)
                || sid === systemAgentUUID(descriptor.ownerAgentId),
        );
    }
    return false;
}

/**
 * Map a WorkflowActor (and optional host-attested admin flag or internal ensure/cascade context)
 * into a SystemWorkflowPolicyActor. Agents never escalate to portal_admin.
 */
export function policyActorFromWorkflowActor(
    actor: { kind: string; sessionId?: string; provider?: string; subject?: string; name?: string; admin?: unknown } | null | undefined,
    options?: {
        managerEnsure?: { marker?: string | null; sessionId?: string | null } | null;
        ownerCascade?: { ownerSessionId?: string | null } | null;
    },
): SystemWorkflowPolicyActor {
    if (options?.managerEnsure) {
        return {
            kind: "manager_ensure",
            ...(options.managerEnsure.marker !== undefined ? { marker: options.managerEnsure.marker } : {}),
            ...(options.managerEnsure.sessionId !== undefined ? { sessionId: options.managerEnsure.sessionId } : {}),
        };
    }
    if (options?.ownerCascade) {
        return {
            kind: "owner_cascade",
            ...(options.ownerCascade.ownerSessionId !== undefined ? { ownerSessionId: options.ownerCascade.ownerSessionId } : {}),
        };
    }
    if (!actor || typeof actor !== "object") {
        return { kind: "system", name: "unknown" };
    }
    if (actor.kind === "user") {
        if (actor.admin === true) {
            return {
                kind: "portal_admin",
                ...(typeof actor.provider === "string" ? { provider: actor.provider } : {}),
                ...(typeof actor.subject === "string" ? { subject: actor.subject } : {}),
            };
        }
        return {
            kind: "user",
            ...(typeof actor.provider === "string" ? { provider: actor.provider } : {}),
            ...(typeof actor.subject === "string" ? { subject: actor.subject } : {}),
        };
    }
    if (actor.kind === "system") {
        if (actor.admin === true) {
            return { kind: "portal_admin" };
        }
        return {
            kind: "system",
            ...(typeof actor.name === "string" ? { name: actor.name } : {}),
        };
    }
    if (actor.kind === "agent") {
        return {
            kind: "agent",
            ...(typeof actor.sessionId === "string" ? { sessionId: actor.sessionId } : {}),
        };
    }
    return { kind: "system", name: "unknown" };
}

/** Map a SessionDefinitionActor into a SystemWorkflowPolicyActor. */
export function policyActorFromSessionDefinitionActor(
    actor: { kind: string; sessionId?: string; provider?: string; subject?: string; name?: string } | null | undefined,
): SystemWorkflowPolicyActor {
    if (!actor || typeof actor !== "object") return { kind: "system", name: "unknown" };
    if (actor.kind === "session") {
        return { kind: "agent", ...(typeof actor.sessionId === "string" ? { sessionId: actor.sessionId } : {}) };
    }
    if (actor.kind === "user") {
        return {
            kind: "user",
            ...(typeof actor.provider === "string" ? { provider: actor.provider } : {}),
            ...(typeof actor.subject === "string" ? { subject: actor.subject } : {}),
        };
    }
    return { kind: "system", ...(typeof actor.name === "string" ? { name: actor.name } : {}) };
}

function deny(operation: SystemWorkflowPolicyOperation): SystemWorkflowPolicyDecision {
    return {
        allowed: false,
        code: SYSTEM_WORKFLOW_LOCKED,
        reason: `System workflow is locked; operation "${operation}" is not permitted.`,
    };
}

/**
 * Single authority policy for every operation on a marked system Workflow run or definition.
 * Allows only:
 *   - Sandbox Manager ensure: start, dispatch (re-drive), recover, internal attach;
 *   - Portal-attested admin: pause, resume, stop, cancel;
 *   - Owner-ended cascade: cancel only;
 *   - Reads (no new read gate).
 * Refuses everything else with SYSTEM_WORKFLOW_LOCKED.
 */
// TLA+: docs/formal/tools-sandbox/ToolsSandboxCleanupDriver.tla Control
export function systemWorkflowPolicy({ marker, operation, actor }: SystemWorkflowPolicyInput): SystemWorkflowPolicyDecision {
    const normalizedMarker = normalizeSystemMarker(marker);
    if (!normalizedMarker) return { allowed: true };
    if (operation === "read") return { allowed: true };
    if (!actor || typeof actor !== "object") return deny(operation);

    switch (actor.kind) {
        case "manager_ensure": {
            if (actor.marker !== undefined && normalizeSystemMarker(actor.marker) !== normalizedMarker) {
                return deny(operation);
            }
            return MANAGER_ENSURE_ALLOWED.has(operation) ? { allowed: true } : deny(operation);
        }
        case "portal_admin":
            return PORTAL_ADMIN_ALLOWED.has(operation) ? { allowed: true } : deny(operation);
        case "owner_cascade":
            return OWNER_CASCADE_ALLOWED.has(operation) ? { allowed: true } : deny(operation);
        case "agent":
        case "user":
        case "mcp":
        case "system":
        case "raw_command":
        default:
            return deny(operation);
    }
}

/** Enforce systemWorkflowPolicy, throwing WorkflowStoreError(SYSTEM_WORKFLOW_LOCKED) on refusal. */
export function assertSystemWorkflowPolicy(input: SystemWorkflowPolicyInput): void {
    const decision = systemWorkflowPolicy(input);
    if (!decision.allowed) {
        throw new WorkflowStoreError(decision.code, decision.reason, { operation: input.operation });
    }
}

export interface SystemWorkflowMarkerReader {
    readSessionSystemRef(sessionId: string): Promise<string | null>;
    readRun?(runId: string): Promise<{ systemRef?: string | null; workflowSessionId: string } | null>;
}

/**
 * Resolve a `SystemWorkflowMarkerReader` from `catalog` first, then `client`
 * only if `client` exposes `_workflowStoreOrNull` as a function. Returns `null`
 * when neither provides a Workflow store (in which case no system run can exist).
 */
export function resolveSystemWorkflowMarkerReader(
    catalog?: { workflowStore?: () => SystemWorkflowMarkerReader | null | undefined } | null,
    client?: { _workflowStoreOrNull?: () => SystemWorkflowMarkerReader | null | undefined } | null,
): SystemWorkflowMarkerReader | null {
    const fromCatalog = typeof catalog?.workflowStore === "function"
        ? catalog.workflowStore()
        : null;
    if (fromCatalog) return fromCatalog;
    const fromClient = typeof client?._workflowStoreOrNull === "function"
        ? client._workflowStoreOrNull()
        : null;
    return fromClient ?? null;
}

export type GuardedSessionEventInput =
    | {
        mode?: "enqueue";
        duroxideClient: {
            enqueueEvent(instanceId: string, queueName: string, payload: string): Promise<unknown>;
        };
        markerReader: SystemWorkflowMarkerReader | null | undefined;
        instanceId: string;
        queueName: string;
        payload: string;
        sessionId?: string | null;
        actor?: SystemWorkflowPolicyActor | null;
        /** Already-read immutable `sessions.system_ref` for `sessionId` (`undefined` = unknown, read via `markerReader`). */
        knownSessionMarker?: string | null;
        beforeSend?: () => void | Promise<void>;
        send?: never;
    }
    | {
        mode: "raise";
        duroxideClient: {
            raiseEvent(instanceId: string, eventName: string, payload: unknown): Promise<unknown>;
        };
        markerReader: SystemWorkflowMarkerReader | null | undefined;
        instanceId: string;
        eventName: string;
        payload: unknown;
        sessionId?: string | null;
        actor?: SystemWorkflowPolicyActor | null;
        /** Already-read immutable `sessions.system_ref` for `sessionId` (`undefined` = unknown, read via `markerReader`). */
        knownSessionMarker?: string | null;
        beforeSend?: () => void | Promise<void>;
        send?: never;
    }
    | {
        mode?: "send";
        markerReader: SystemWorkflowMarkerReader | null | undefined;
        instanceId: string;
        sessionId?: string | null;
        actor?: SystemWorkflowPolicyActor | null;
        /** Already-read immutable `sessions.system_ref` for `sessionId` (`undefined` = unknown, read via `markerReader`). */
        knownSessionMarker?: string | null;
        beforeSend?: () => void | Promise<void>;
        send: () => unknown | Promise<unknown>;
    };

export interface GuardedSessionEventCheckInput {
    markerReader: SystemWorkflowMarkerReader | null | undefined;
    instanceId: string;
    sessionId?: string | null;
    actor?: SystemWorkflowPolicyActor | null;
    /** Already-read immutable `sessions.system_ref` for `sessionId` (`undefined` = unknown, read via `markerReader`). */
    knownSessionMarker?: string | null;
}

/**
 * Check-only form of `enqueueGuardedSessionEvent`: reads the target's system marker
 * (`session-<id>`, explicit `sessionId`, or `wft-<runId>`) and enforces `systemWorkflowPolicy`
 * under operation `"raw_command"`, throwing `WorkflowStoreError(SYSTEM_WORKFLOW_LOCKED)` before
 * any orchestration start, catalog write, or event send.
 */
// TLA+: docs/formal/tools-sandbox/ToolsSandboxCleanupDriver.tla Control
export async function assertGuardedSessionEventAllowed(input: GuardedSessionEventCheckInput): Promise<void> {
    const instanceId = String(input.instanceId ?? "").trim();
    const actor: SystemWorkflowPolicyActor = input.actor ?? { kind: "raw_command" };
    const reader = input.markerReader ?? null;
    if (!reader && input.knownSessionMarker === undefined) return;
    const explicitSessionId = typeof input.sessionId === "string"
        ? input.sessionId.replace(/^session-/, "").trim()
        : "";
    const candidateSessionIds = new Set<string>();
    if (instanceId.startsWith("session-")) {
        const parsed = instanceId.slice("session-".length).trim();
        if (parsed) candidateSessionIds.add(parsed);
    }
    if (explicitSessionId) candidateSessionIds.add(explicitSessionId);
    const readSystemRef = reader && typeof reader === "object" && "readSessionSystemRef" in reader && typeof reader.readSessionSystemRef === "function"
        ? (id: string) => reader.readSessionSystemRef(id)
        : null;
    for (const sid of candidateSessionIds) {
        const hasKnown = input.knownSessionMarker !== undefined && explicitSessionId !== "" && sid === explicitSessionId;
        const marker = hasKnown
            ? input.knownSessionMarker
            : readSystemRef ? await readSystemRef(sid) : null;
        if (normalizeSystemMarker(marker)) {
            assertSystemWorkflowPolicy({ marker, operation: "raw_command", actor });
        }
    }
    if (instanceId.startsWith("wft-") && reader && typeof reader.readRun === "function") {
        const runId = instanceId.slice("wft-".length).trim();
        if (runId) {
            const run = await reader.readRun(runId);
            if (run) {
                const marker = run.systemRef ?? (readSystemRef ? await readSystemRef(run.workflowSessionId) : null);
                if (normalizeSystemMarker(marker)) {
                    assertSystemWorkflowPolicy({ marker, operation: "raw_command", actor });
                }
            }
        }
    }
}

/**
 * Single guarded ingress for direct enqueue/raise calls targeting a session or Workflow controller
 * instance (`session-<id>` or `wft-<runId>`). Reads the target's system marker and consults
 * `systemWorkflowPolicy` under operation `"raw_command"`, refusing any marked target with
 * `SYSTEM_WORKFLOW_LOCKED` before `beforeSend` or queueing runs.
 */
// TLA+: docs/formal/tools-sandbox/ToolsSandboxCleanupDriver.tla Control
export async function enqueueGuardedSessionEvent(input: GuardedSessionEventInput): Promise<void> {
    const instanceId = String(input.instanceId ?? "").trim();
    await assertGuardedSessionEventAllowed(input);
    if (input.beforeSend) {
        const maybePromise = input.beforeSend();
        if (maybePromise && typeof (maybePromise as PromiseLike<unknown>).then === "function") {
            await maybePromise;
        }
    }
    if ("send" in input && typeof input.send === "function") {
        await input.send();
    } else if (input.mode === "raise") {
        await input.duroxideClient.raiseEvent(instanceId, input.eventName, input.payload);
    } else {
        await input.duroxideClient.enqueueEvent(instanceId, input.queueName, input.payload);
    }
}
