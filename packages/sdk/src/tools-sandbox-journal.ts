/**
 * ToolsSandbox durable call journal, managed execution dispatcher, cancellation,
 * and interrupted-call recovery protocol.
 *
 * Aligns directly with:
 *   - the provider contract (`ToolsSandboxManaged`, `ToolsSandboxCallRef`)
 *   - the CMS tables (`tools_sandboxes`, `session_sandbox_bindings`, `managed_tool_calls`)
 *   - the writer lease store (`CheckoutWriterLeaseStore`)
 *   - Formal models `ToolsSandboxCallEnd.tla`, `ToolsSandboxSaveLock.tla`, `ToolsSandboxMembers.tla`, `TurnConsistency.tla`,
 *     and `WorkflowToolInvocation.tla`.
 *
 * Provider-neutral: zero host-infrastructure concepts.
 */
import { foldersForSandboxProvider, foldersOfPod, onlyOptionalFoldersDiffer, sandboxFoldersRevision } from "./tools-sandbox-workspace.js";
import crypto from "node:crypto";
import {
    TOOLS_SANDBOX_PROVIDER_ERROR_RETRYABLE,
    ToolsSandboxError,
    ToolsSandboxProviderError,
    assertCallRefMatchesHandle,
    buildToolsSandboxCatalogRef,
    canonicalizeJsonRfc8785,
    computeToolsSandboxInputHash,
    isToolsSandboxError,
    isToolsSandboxProviderError,
    isValidToolsSandboxIdentifier,
    shellIdOf,
    validateToolsSandboxCatalog,
    verifyToolsSandboxProfileRepin,
    type ToolsSandboxAcquireIntent,
    type ToolsSandboxBinding,
    type ToolsSandboxCallRef,
    type ToolsSandboxCatalog,
    type ToolsSandboxComputeState,
    type ToolsSandboxErrorCode,
    type ToolsSandboxExecutionClass,
    type ToolsSandboxExecutorCapabilities,
    type ToolsSandboxLookup,
    type ToolsSandboxScriptMessage,
    type ToolsSandboxScriptReply,
    type ToolsSandboxManagedCall,
    type ToolsSandboxManagedHandle,
    type ToolsSandboxManagedResult,
    type ToolsSandboxMember,
    type ToolsSandboxMemberRole,
    type ToolsSandboxMode,
    type ToolsSandboxProfile,
    type ToolsSandboxProfileSnapshot,
    type ToolsSandboxWorkspace,
} from "./tools-sandbox.js";
import { raceWithTimeoutAndSignal, type ToolsSandboxProviderRegistry, type ToolsSandboxProviderRegistryView } from "./null-tools-sandbox.js";
import {
    attemptOfWorkflowCall,
    MANAGED_SANDBOX_CANCEL_CALL_TOOL,
    negotiateToolsSandboxCatalog,
} from "./tools-sandbox-routing.js";
import { sandboxToolArguments } from "./tools-sandbox-text-tools.js";
import { CALL_DID_NOT_START, CALL_GAVE_NO_RESULT, CALL_MAY_STILL_RUN, OTHER_FILES_AFTER_RESTART, SKILL_FILES_CALL, entryOf, ordersEnd, wordsWithoutResult, type ReconciledCallEntry } from "./tools-sandbox-call-end.js";
import type { PgSessionCatalog, CheckoutWriterLeaseRow } from "./cms.js";
import { WORKFLOW_SCRIPT_CALL_NAME } from "./reserved-tool-names.js";

// ─── Narrow CMS and Workspace Seam Interfaces ──────────────────────────────────

export type { ReconciledCallEntry } from "./tools-sandbox-call-end.js";
export type ManagedToolCallStatus = "pending" | "completed" | "failed" | "cancelled";
export type ManagedToolCallJobState = "running" | "exited" | "unknown";

// STALE_EPOCH is intentionally EXCLUDED from PRE_START_REFUSAL_CODES because
// 02-provider.md does not guarantee that STALE_EPOCH from invoke means the call never
// started (a concurrent worker takeover may race mid-invoke). On STALE_EPOCH, keep the
// journal row pending and the lease held so the new channel owner reconciles via lookup.
// STALE_EPOCH, RELEASE_UNCONFIRMED (release/cancel termination unproven),
// and OUTPUT_EXPIRED (readOutput handle expiry) are intentionally EXCLUDED from
// PRE_START_REFUSAL_CODES for invoke so they never release a write's checkout lease as
// "nothing ran". START_CHANGED from invoke is handled explicitly below under the pinned
// Contract rule (START_CHANGED from invoke means REFUSED BEFORE ENTRY; a restart
// during an in-flight call must answer PROVIDER_UNAVAILABLE / disconnect, never START_CHANGED).
const PRE_START_REFUSAL_CODES: ReadonlySet<ToolsSandboxErrorCode | "INVALID_INPUT"> = new Set([
    "INVALID_INPUT",
    "SANDBOX_BUSY",
    "CATALOG_MISMATCH",
    "PROFILE_UNAVAILABLE",
    "WORKSPACE_UNAVAILABLE",
    "CALL_CONFLICT",
]);

const JOB_STOPPING_TOOL_NAMES: ReadonlySet<string> = new Set([
    "stop_bash",
    "stop_powershell",
    "cancel_job",
]);

export interface ManagedToolCallKey {
    readonly sandboxId: string;
    readonly lifetimeId: string;
    readonly role: ToolsSandboxMemberRole;
    readonly callId: string;
}

export interface ManagedToolCallPinnedContext {
    readonly catalogDigest: string;
    readonly effectiveGrantsHash?: string | null;
    readonly workingDirectory?: unknown;
    readonly workspaceRevision?: string | null;
    readonly checkoutRefs?: readonly string[];
}

export interface ManagedToolCallRecord extends ManagedToolCallKey {
    readonly sessionId: string;
    readonly turnId: string | null;
    readonly sourceCallId: string;
    readonly toolName: string;
    readonly executionClass: ToolsSandboxExecutionClass;
    readonly inputHash: string;
    /** RFC 8785 canonical JSON of original arguments. */
    readonly argumentsCanonical: string | null;
    readonly pinnedContext: ManagedToolCallPinnedContext;
    /** Canonical SHA-256 hex digest of pinnedContext (immune to DB jsonb key reordering). */
    readonly pinnedContextDigest: string;
    readonly originalAllocationId: string;
    readonly originalStartId: string;
    readonly originalLeaseEpoch: number;
    readonly status: ManagedToolCallStatus;
    readonly jobTreeState: ManagedToolCallJobState;
    readonly outcome: unknown;
    readonly exitCode: number | null;
    readonly outputHandle: string | null;
    /** The end of the call was asked for. It stays, also when the call has its result. */
    readonly cancelRequested?: boolean;
    readonly createdAt: string;
    readonly updatedAt: string;
    /** Only its key, its state, its times and its checksums are left. Nobody knows its arguments and its result any more. */
    readonly contentRemoved?: boolean;
}

export interface RecordPendingManagedToolCallInput extends ManagedToolCallKey {
    readonly sessionId: string;
    readonly turnId: string | null;
    readonly sourceCallId: string;
    readonly toolName: string;
    readonly executionClass: ToolsSandboxExecutionClass;
    readonly inputHash: string;
    readonly argumentsCanonical?: string | null;
    readonly pinnedContext: ManagedToolCallPinnedContext;
    readonly pinnedContextDigest?: string;
    readonly allocationId: string;
    readonly startId: string;
    readonly leaseEpoch: number;
}

/**
 * The Workflow step that a command works for. The database refuses the command when the step is decided. `attempt`: for a
 * script, also when a newer attempt was admitted.
 */
export interface WorkflowStepOfCall { readonly nodeExecutionId: string; readonly attempt?: number }

export interface RecordPendingAndReserveInput extends RecordPendingManagedToolCallInput {
    readonly argumentsCanonical: string;
    readonly pinnedContextDigest: string;
    readonly checkoutRefs: readonly string[];
    readonly holderId?: string;
    readonly turnAttempt?: string;
    readonly workflowStep?: WorkflowStepOfCall;
}

export type RecordPendingManagedToolCallResult =
    | { readonly kind: "created"; readonly record: ManagedToolCallRecord }
    | { readonly kind: "existing"; readonly record: ManagedToolCallRecord };

export interface CompleteManagedToolCallInput extends ManagedToolCallKey {
    readonly status: "completed" | "failed" | "cancelled";
    readonly jobTreeState: ManagedToolCallJobState;
    readonly outcome: unknown;
    readonly exitCode?: number | null;
    readonly outputHandle?: string | null;
    /** Allows CMS to fast-path read completions without a transaction or sandbox lock. */
    readonly executionClass?: ToolsSandboxExecutionClass;
    /** The call itself closes its row in its running turn, so the SDK tells the portal its end. Else the store does. */
    readonly toldByCaller?: boolean;
    /** The row closes only because its time is over. Nothing happened in the sandbox, so its idle time goes on. */
    readonly noActivity?: boolean;
}

export interface ManagedToolCallsOfTurn {
    readonly calls: readonly ManagedToolCallRecord[];
    readonly total: number;
    /** The sandbox was restarted, and no saved conversation says so. */
    readonly restarted?: boolean;
}

export interface ManagedToolCallJournalStore {
    /**
     * True when completeCall and updateJobTreeState('exited')
     * settle member checkout_writer_leases atomically
     * inside the SAME CMS transaction, eliminating crash windows and redundant SQL round-trips.
     */
    readonly atomicLeaseSettlement?: boolean;
    recordPending(input: RecordPendingManagedToolCallInput): Promise<RecordPendingManagedToolCallResult>;
    /** Single atomic transaction checking membership, recording call, and reserving leases. */
    recordPendingAndReserve(input: RecordPendingAndReserveInput): Promise<RecordPendingManagedToolCallResult>;
    /** Closes a pending call. Null: somebody else closed it before, and nothing changed. The store tells the portal its end. */
    completeCall(input: CompleteManagedToolCallInput): Promise<ManagedToolCallRecord | null>;
    /** Writes down that the end of the call was asked for. With `step`: only while the step waits with this attempt, else STALE_EPOCH. */
    markCancelRequested?(key: ManagedToolCallKey, step?: WorkflowStepOfCall): Promise<void>;
    updateJobTreeState(key: ManagedToolCallKey, jobTreeState: ManagedToolCallJobState): Promise<ManagedToolCallRecord | null>;
    getCall(key: ManagedToolCallKey): Promise<ManagedToolCallRecord | null>;
    listOutstandingCalls(filter: {
        readonly sandboxId: string;
        readonly lifetimeId: string;
        readonly role?: ToolsSandboxMemberRole;
    }): Promise<readonly ManagedToolCallRecord[]>;
    /** The closed calls of which something can still run: their jobTreeState is not "exited". */
    listRunningJobCalls?(filter: {
        readonly sandboxId: string;
        readonly lifetimeId: string;
        readonly role?: ToolsSandboxMemberRole;
    }): Promise<readonly ManagedToolCallRecord[]>;
    /** The agent's newest calls of these turns, the oldest first, and how many calls they have. */
    listCallsOfTurns?(filter: { readonly sandboxId: string; readonly lifetimeId: string; readonly turnIds: readonly string[]; readonly limit: number | null; readonly toolName?: string }): Promise<ManagedToolCallsOfTurn>;
    /** Verify whether an output handle belongs to a journaled call of this session lifetime/role before acquiring. */
    hasOutputHandle?(filter: {
        readonly sandboxId: string;
        readonly lifetimeId: string;
        readonly role: ToolsSandboxMemberRole;
        readonly outputHandle: string;
    }): Promise<boolean>;
}

/**
 * Mirrors the `session_sandbox_bindings` + `tools_sandboxes` CMS operations.
 */
export interface ToolsSandboxAuthorityBindingRow {
    readonly sessionId: string;
    readonly lifetimeId: string;
    readonly kind: "null" | "dedicated" | "shared";
    readonly sandboxId: string | null;
    readonly membershipState: "active" | "detaching" | "detached" | "revoked";
    readonly agentOwnerId: string | null;
    readonly agentLeaseEpoch: number;
    readonly agentStartId: string | null;
    readonly controlOwnerId: string | null;
    readonly controlLeaseEpoch: number;
    readonly controlStartId: string | null;
    readonly acquireAttempted: boolean;
    readonly stoppedNoticePending?: boolean;
    /** Folded from tools_sandboxes join so cached-handle liveness checks cost zero extra queries. */
    readonly sandboxComputeState?: ToolsSandboxComputeState | null;
    readonly sandboxAllocationId?: string | null;
    readonly effectiveGrants?: Record<string, unknown>;
}

export interface ToolsSandboxAuthoritySandboxRow {
    readonly sandboxId: string;
    readonly ownerId: string;
    readonly lifetime: ToolsSandboxMode;
    readonly providerId: string;
    readonly profileId: string;
    readonly profileRevision: string;
    readonly profileSnapshot?: ToolsSandboxProfileSnapshot | null;
    readonly workspaceRef: string | null;
    readonly workspaceRevision: string | null;
    /** The folders that the pod of now has, as its start wrote them down. */
    readonly podWorkspace?: ToolsSandboxWorkspace | null;
    /** The same of its last start, also when it does not run any more. Null: it never started with folders. */
    readonly lastPodWorkspace?: ToolsSandboxWorkspace | null;
    readonly computeState: ToolsSandboxComputeState;
    readonly allocationId: string | null;
    readonly lastStoppedAt?: Date | null;
    readonly version: number;
}

export interface BeginToolsSandboxAcquireResult {
    readonly binding: ToolsSandboxBinding;
    readonly member: ToolsSandboxMember;
    readonly sandbox: ToolsSandboxAuthoritySandboxRow;
    /** Set when minting a new allocation repinned the sandbox from an older revision. */
    readonly repinnedFromRevision?: string;
}

export interface ToolsSandboxAuthorityStore {
    requireSessionSandboxBinding(sessionId: string): Promise<ToolsSandboxAuthorityBindingRow>;
    getToolsSandbox(sandboxId: string): Promise<ToolsSandboxAuthoritySandboxRow | null>;
    beginToolsSandboxAcquire(input: {
        readonly sessionId: string;
        readonly lifetimeId: string;
        readonly role: ToolsSandboxMemberRole;
        readonly ownerId: string;
        readonly forceEpochAdvance?: boolean;
        readonly intent?: ToolsSandboxAcquireIntent;
        readonly expectedProfileRevision?: string | null;
        readonly repinProfileRevision?: string | null;
        readonly repinProfileSnapshot?: ToolsSandboxProfileSnapshot | null;
        readonly expectedLeaseEpoch?: number;
        readonly folders?: { readonly revision: string; readonly workspace?: ToolsSandboxWorkspace | null; readonly stoppedBefore?: boolean };
        readonly workflowStep?: WorkflowStepOfCall;
    }): Promise<BeginToolsSandboxAcquireResult>;
    completeToolsSandboxAcquire(input: {
        readonly sandboxId: string;
        readonly sessionId: string;
        readonly lifetimeId: string;
        readonly role: ToolsSandboxMemberRole;
        readonly leaseEpoch: number;
        readonly allocationId: string;
        readonly startId: string;
        readonly workspaceRevision: string | null;
        readonly intent?: ToolsSandboxAcquireIntent;
    }): Promise<void>;
    reportToolsSandboxAllocationLost(input: {
        readonly sandboxId: string;
        readonly allocationId: string;
        readonly errorCode?: string;
        /** The provider refused the start for good. Changes nothing unless the sandbox still starts. */
        readonly startFailed?: boolean;
    }): Promise<{ readonly transitioned?: boolean } | void>;
    hasActiveMemberForSandbox?(sandboxId: string): Promise<boolean>;
    consumeToolsSandboxStoppedNotice?(sessionId: string, lifetimeId: string, allocationId: string): Promise<boolean>;
}

export type ToolsSandboxWriterLeaseState = "active" | "job_running";

export type ToolsSandboxWriterReleaseProof =
    | "call_exited"
    | "job_tree_exited"
    | "member_detached"
    | "resource_released"
    | "portal_write_finished";

export interface ToolsSandboxWriterHolder {
    readonly sandboxId: string | null;
    readonly sessionId: string;
    readonly lifetimeId: string;
    readonly role: ToolsSandboxMemberRole;
    readonly holderId?: string | null;
    readonly callId: string;
    readonly allocationId?: string | null;
    readonly startId?: string | null;
    readonly leaseEpoch?: number;
}

export interface ToolsSandboxWriterLeaseRecord {
    readonly checkoutRef: string;
    readonly holder: ToolsSandboxWriterHolder;
    readonly state: ToolsSandboxWriterLeaseState;
    readonly acquiredAt: string;
    readonly updatedAt: string;
}

export type ReserveToolsSandboxWritersResult =
    | { readonly ok: true; readonly reserved: readonly ToolsSandboxWriterLeaseRecord[] }
    | {
        readonly ok: false;
        readonly code: "WORKSPACE_BUSY";
        readonly message: string;
        readonly conflicts: readonly ToolsSandboxWriterLeaseRecord[];
    };

export interface ToolsSandboxWriterLeaseListFilter {
    readonly checkoutRefs?: readonly string[];
    readonly sandboxId?: string;
    readonly lifetimeId?: string;
}

export interface ToolsSandboxWriterLeaseStore {
    reserve(req: {
        readonly checkoutRefs: readonly string[];
        readonly holder: ToolsSandboxWriterHolder;
        /** Admit another call of the same agent member while its lease is active/job_running. */
        readonly allowSameMemberReuse?: boolean;
    }): Promise<ReserveToolsSandboxWritersResult>;
    transition(req: {
        readonly checkoutRefs: readonly string[];
        readonly holder: ToolsSandboxWriterHolder;
        readonly state: ToolsSandboxWriterLeaseState;
    }): Promise<{ readonly updated: number }>;
    release(req: {
        readonly checkoutRefs: readonly string[];
        readonly holder: ToolsSandboxWriterHolder;
        readonly proof: ToolsSandboxWriterReleaseProof;
    }): Promise<{ readonly released: number }>;
    /** ONE atomic member-scoped settlement across all live write calls of the member (no re-anchoring). */
    settleMemberLeases?(req: {
        readonly checkoutRefs?: readonly string[] | null;
        readonly sandboxId: string;
        readonly sessionId: string;
        readonly lifetimeId: string;
        readonly role: ToolsSandboxMemberRole;
        /** Used by InMemoryToolsSandboxWriterLeaseStore so SQL and in-memory run the exact same predicate atomically. */
        readonly liveWriteCalls?: readonly ManagedToolCallRecord[];
    }): Promise<{ readonly released: number; readonly updated: number }>;
    list(filter?: readonly string[] | ToolsSandboxWriterLeaseListFilter): Promise<readonly ToolsSandboxWriterLeaseRecord[]>;
}

/**
 * What the sandbox said about a call: two facts, and each one decides one thing.
 *
 * `end`: how the call ended. Null: it still runs. `noRecord`: the program in the pod started again since, and does not know it.
 * `tree`: whether a process of it can still write. `restarted`: the answer comes from a later start of that program.
 */
export type ToolsSandboxAnswer = {
    readonly tree: ManagedToolCallJobState;
    readonly restarted: boolean;
} & ({ readonly end: "result"; readonly outcome: ToolsSandboxManagedResult } | { readonly end: "neverStarted"; readonly reason?: string } | { readonly end: "noRecord" | "noResult" | null });

/** No result can come any more. It proves no end: a lost pod is not gone, and only its confirmed release says that its processes ended. */
const NO_RESULT: ToolsSandboxAnswer = { end: "noResult", tree: "unknown", restarted: false };

type StartedCall = { readonly callStartId: string; readonly handleStartId: string };

/** Only on the start that got the call does "not started" prove that nothing of it ran. */
export function readAnswer(lookup: ToolsSandboxLookup, { callStartId, handleStartId }: StartedCall): ToolsSandboxAnswer {
    const restarted = callStartId !== handleStartId;
    switch (lookup.status) {
        case "completed": return { end: "result", outcome: lookup.outcome, tree: lookup.outcome.jobTreeState === "exited" ? "exited" : "running", restarted };
        case "running": return { end: null, tree: "running", restarted };
        case "notStarted": return restarted ? { end: "noRecord", tree: "unknown", restarted } : { end: "neverStarted", tree: "exited", restarted };
        default: return { end: "noResult", tree: lookup.jobTreeState, restarted };
    }
}

/**
 * Whoever closed the row stopped waiting, and could only say that the command may still run. So its result can still come, once: until
 * the end is proven. The same rule as `closedWithoutProof` in cms.ts.
 */
export function closedWithoutProof(call: { readonly status: ManagedToolCallStatus; readonly jobTreeState?: ManagedToolCallJobState; readonly outcome?: unknown }): boolean {
    return (call.status === "failed" || call.status === "cancelled") && call.jobTreeState !== "exited" && (call.outcome as { end?: string } | null | undefined)?.end === "noResult";
}

/**
 * What an answer changes in the row of a call. Null: nothing. `close`: how a pending row closes, by a result or because no result
 * can come. `tree` is always the tree of the answer: a closed row says nothing about its processes.
 *
 * With a cancel mark, a process that still runs keeps the row open, and the next one who asks finds it.
 */
// TLA+: docs/formal/tools-sandbox/ToolsSandboxScript.tla KillCall
export function rowAfter(
    call: { readonly status: ManagedToolCallStatus; readonly executionClass: ToolsSandboxExecutionClass; readonly cancelRequested?: boolean; readonly jobTreeState?: ManagedToolCallJobState; readonly outcome?: unknown },
    answer: ToolsSandboxAnswer,
): { readonly tree: ManagedToolCallJobState; readonly close?: { readonly status: "completed" | "failed" | "cancelled"; readonly outcome: unknown } } | null {
    const { end, tree } = answer;
    const late = end === "result" && closedWithoutProof(call);
    if (call.status !== "pending" && !late) return tree === call.jobTreeState || call.jobTreeState === "exited" ? null : { tree };
    if (end === null) return null;
    if (end === "result") {
        return { tree, close: { status: "completed", outcome: answer.outcome.jobTreeState === tree ? answer.outcome : { ...answer.outcome, jobTreeState: tree } } };
    }
    if (call.cancelRequested && tree === "running") return null;
    const outcome = end === "neverStarted" ? { end, error: answer.reason ? `${CALL_DID_NOT_START} Reason: ${answer.reason}` : CALL_DID_NOT_START }
        : { end: "noResult", error: wordsWithoutResult(call, tree) };
    return { tree, close: { status: call.cancelRequested ? "cancelled" : "failed", outcome } };
}

/**
 * How an open row closes when the one who ordered its end stops waiting: so the portal gets an end within seconds. A result that comes
 * later replaces it (closedWithoutProof). Null for a script and its tools, which have no turn: they wait for the proof, and the portal never saw them.
 */
export function rowWithoutEnd(
    call: { readonly status: ManagedToolCallStatus; readonly executionClass: ToolsSandboxExecutionClass; readonly role: ToolsSandboxMemberRole; readonly turnId?: string | null },
    tree: ManagedToolCallJobState,
): ReturnType<typeof rowAfter> {
    if (call.status !== "pending" || (call.role === "agent" && (call.turnId ?? null) === null)) return null;
    return { tree, close: { status: "cancelled", outcome: { end: "noResult", error: wordsWithoutResult({ ...call, cancelRequested: true }, tree) } } };
}

/** `gone`: the pod does not answer any more, so no result comes. `stale`: another worker has the channel. `failed`: no answer, so nothing changes. */
export type AskedSandbox<Handle> = { readonly handle: Handle } & (
    { readonly answer: ToolsSandboxAnswer } | { readonly gone: unknown } | { readonly stale: unknown } | { readonly failed: unknown });

/**
 * Asks the sandbox about one call. When the program in the pod started again, or does not know the call, it takes a fresh channel
 * once and asks again: the old one may speak for a program that is gone. A refusal that no retry can change is an answer too:
 * nothing will be known about the call any more.
 */
// TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla Answer
export async function askSandbox<Handle extends { readonly startId: string }>(input: {
    readonly callStartId: string;
    readonly handle: Handle;
    readonly look: (handle: Handle) => Promise<ToolsSandboxLookup>;
    readonly takeFresh: (handle: Handle) => Promise<Handle>;
    /** For a call with a cancel mark: asks for its end before each look. If this fails, the look says what is left. */
    readonly cancel?: (handle: Handle) => Promise<unknown>;
    /** `handle` is new, so only a restart is a reason for another one. */
    readonly fresh?: boolean;
}): Promise<AskedSandbox<Handle>> {
    let { handle } = input;
    const codeOf = (err: unknown) => (isToolsSandboxProviderError(err) ? err.code : null);
    const without = (err: unknown): AskedSandbox<Handle> =>
        codeOf(err) === "ALLOCATION_LOST" ? { handle, gone: err } : codeOf(err) === "STALE_EPOCH" ? { handle, stale: err } : { handle, failed: err };
    for (let again = false; ; again = true) {
        const starts = { callStartId: input.callStartId, handleStartId: handle.startId };
        let answer: ToolsSandboxAnswer | null = null;
        try {
            await input.cancel?.(handle).catch(() => {});
            answer = readAnswer(await input.look(handle), starts);
            if (answer.tree !== "unknown" || again || input.fresh) return { handle, answer };
        } catch (err) {
            const code = codeOf(err);
            if (code === null || code === "ALLOCATION_LOST" || code === "STALE_EPOCH") return without(err);
            if (code !== "START_CHANGED" || again) {
                return isToolsSandboxProviderError(err) && err.retryable && code !== "START_CHANGED" ? without(err)
                    : { handle, answer: { end: "noResult", tree: "unknown", restarted: code === "START_CHANGED" || starts.callStartId !== starts.handleStartId } };
            }
        }
        try {
            handle = await input.takeFresh(handle);
        } catch (err) {
            return without(err);
        }
    }
}

/** The call keeps its checkouts locked while something of it can still write, however it ended. The same rule as `keepsLock` in cms.ts. */
export function isLiveMemberWriteCall(rec: ManagedToolCallRecord): boolean {
    return rec.executionClass === "write" && (rec.status === "pending" || rec.jobTreeState !== "exited");
}

// ─── Canonical Digests & Deterministic Call Identity ───────────────────

/**
 * Canonical SHA-256 hex digest over normalized pinnedContext fields.
 * Immune to database jsonb key-reordering.
 */
export function computePinnedContextDigest(ctx: ManagedToolCallPinnedContext | Record<string, unknown> | null | undefined): string {
    const rec = ctx && typeof ctx === "object" ? (ctx as Record<string, unknown>) : {};
    const checkoutRefs = Array.isArray(rec.checkoutRefs)
        ? [...rec.checkoutRefs]
            .filter((r): r is string => typeof r === "string" && r.length > 0)
            .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
        : [];
    const canonical = canonicalizeJsonRfc8785({
        catalogDigest: rec.catalogDigest ?? null,
        effectiveGrantsHash: rec.effectiveGrantsHash ?? null,
        workingDirectory: rec.workingDirectory ?? null,
        workspaceRevision: rec.workspaceRevision ?? null,
        checkoutRefs,
    });
    return crypto.createHash("sha256").update(canonical, "utf8").digest("hex");
}

/**
 * Encode an arbitrary provider `sourceCallId` into a valid ToolsSandbox identifier
 * (`^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$`) without lossy sanitization or truncation.
 */
export function encodeToolsSandboxSourceCallId(raw: string): string {
    if (typeof raw !== "string" || raw.trim().length === 0) {
        throw new ToolsSandboxError({
            code: "INVALID_INPUT",
            retryable: false,
            message: "Managed tool call sourceCallId must be a non-empty string.",
        });
    }
    if (isValidToolsSandboxIdentifier(raw)) return raw;
    const digest = crypto.createHash("sha256").update(raw, "utf8").digest("hex").slice(0, 40);
    return `h:${digest}`;
}

export function extractWritableCheckoutRefs(
    workspace: ToolsSandboxWorkspace | undefined | null,
    targetFolders?: readonly string[],
): string[] {
    if (!workspace || !Array.isArray(workspace.folders)) return [];
    const filter = targetFolders && targetFolders.length > 0 ? new Set(targetFolders) : null;
    const refs = new Set<string>();
    for (const folder of workspace.folders) {
        if (filter && !filter.has(folder.name)) continue;
        if (folder.readOnly) continue;
        if (typeof folder.checkoutRef === "string" && folder.checkoutRef.length > 0) {
            refs.add(folder.checkoutRef);
        }
    }
    return [...refs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function callRefForRecord(record: ManagedToolCallRecord): ToolsSandboxCallRef {
    return {
        callId: record.callId,
        turnId: record.turnId,
        sourceCallId: encodeToolsSandboxSourceCallId(record.sourceCallId),
        inputHash: record.inputHash,
        member: {
            sessionId: record.sessionId,
            lifetimeId: record.lifetimeId,
            role: record.role,
            leaseEpoch: record.originalLeaseEpoch,
        },
        allocationId: record.originalAllocationId,
        startId: record.originalStartId,
    };
}

function assertManagedResultMatchesRef(
    result: ToolsSandboxManagedResult,
    expectedRef: ToolsSandboxCallRef,
): void {
    if (!result || typeof result !== "object" || !result.ref) {
        throw new ToolsSandboxError({
            code: "INVALID_INPUT",
            retryable: false,
            message: "Managed provider returned a malformed result without ref.",
        });
    }
    const r = result.ref;
    if (result.callId !== expectedRef.callId
        || r.callId !== expectedRef.callId
        || r.inputHash !== expectedRef.inputHash
        || r.allocationId !== expectedRef.allocationId
        || r.startId !== expectedRef.startId
        || r.member.sessionId !== expectedRef.member.sessionId
        || r.member.lifetimeId !== expectedRef.member.lifetimeId
        || r.member.role !== expectedRef.member.role
        || r.member.leaseEpoch !== expectedRef.member.leaseEpoch) {
        throw new ToolsSandboxProviderError({
            code: "STALE_EPOCH",
            retryable: TOOLS_SANDBOX_PROVIDER_ERROR_RETRYABLE.STALE_EPOCH,
            message: `Managed result ref mismatch for call "${expectedRef.callId}".`,
        });
    }
}

export function formatWorkspaceBusyMessage(ref: string, leaseState: string): string {
    if (leaseState === "job_running") {
        return `WORKSPACE_BUSY: Checkout "${ref}" is reserved by a background job.`;
    }
    return `WORKSPACE_BUSY: Checkout "${ref}" is reserved by an active write.`;
}

// ─── Managed Call Dispatcher & Recovery Engine ───────────────────────────────

interface CachedChannelHandle {
    readonly binding: ToolsSandboxBinding;
    readonly member: ToolsSandboxMember;
    readonly handle: ToolsSandboxManagedHandle;
    readonly catalogDigest: string | null;
    readonly workspaceRevision: string | null;
    /** The folders that the pod has. */
    readonly podWorkspace?: ToolsSandboxWorkspace | null;
    /** The digest of the built-in tool definitions that run there. A revision alone is only a name that the operator gives. */
    readonly definitionsDigest: string | null;
    /** This start took another revision of the profile. `goneTools`: built-in tools that the sandbox had before. */
    readonly newRevision?: { readonly goneTools: readonly string[] };
}

export interface ToolsSandboxDispatcherOptions {
    readonly providers: ToolsSandboxProviderRegistry | ToolsSandboxProviderRegistryView;
    readonly authority: ToolsSandboxAuthorityStore;
    readonly journal: ManagedToolCallJournalStore;
    readonly writerLeases: ToolsSandboxWriterLeaseStore;
    readonly ownerId: string;
    readonly lookupPollIntervalMs?: number;
    readonly lookupPollMaxMs?: number;
    /** How long the start of a turn waits for one answer of the provider about a call. */
    readonly lookTimeoutMs?: number;
    /** Bounded lookup poll after stop_bash / cancelCall to confirm graceful job exit (default 3000 ms). */
    readonly stopPollMaxMs?: number;
    /**
     * Max time (ms) an invoke acquire waits
     * when a sandbox is in `compute_state = 'stopping'` before returning `SANDBOX_BUSY` (default 45_000 ms).
     */
    readonly acquireStoppingMaxWaitMs?: number;
    readonly acquireStoppingPollMs?: number;
    /** Carries out the stop of this sandbox at once, instead of with the next pass of the Cleanup run. Never throws. */
    readonly releaseStoppedSandbox?: (sandboxId: string) => void;
}

/** The tool definitions that a turn opened with. */
export interface ToolsSandboxTurnDefinitions {
    readonly profileRevision: string | null;
    readonly digest: string | null;
    /** The definitions of a sandbox that runs other ones. */
    of(running: ToolsSandboxBinding): Promise<ToolsSandboxRunningDefinitions>;
}

export interface ToolsSandboxRunningDefinitions {
    /** A provider refuses a tool list that does not fit what runs. */
    readonly catalog: ToolsSandboxCatalog;
    readonly effectiveGrantsHash: string;
    /**
     * The class of a tool there. Throws if the tool is gone or takes other input there: the call then does not run, and the
     * next turn opens with the new definitions.
     */
    classOf(toolName: string): ToolsSandboxExecutionClass;
}

function newRevisionNote(started: CachedChannelHandle["newRevision"]): string {
    if (!started) return "";
    const gone = started.goneTools.length > 0 ? ` These tools are gone: ${started.goneTools.join(", ")}.` : "";
    return ` It now runs a new version of its profile, so its tools and programs can differ.${gone}`;
}

/** What runs, if it is not what the turn opened with. */
async function otherDefinitions(
    opened: ToolsSandboxTurnDefinitions | undefined,
    running: Pick<CachedChannelHandle, "binding" | "definitionsDigest">,
): Promise<ToolsSandboxRunningDefinitions | null> {
    return !opened || (running.binding.profileRevision === opened.profileRevision && running.definitionsDigest === opened.digest)
        ? null : await opened.of(running.binding);
}

const definitionsOfStart = ({ binding, sandbox }: BeginToolsSandboxAcquireResult) =>
    ({ binding, definitionsDigest: sandbox?.profileSnapshot?.builtInFamiliesDigest ?? null });

export interface DispatchManagedCallInput {
    readonly sessionId: string;
    readonly role: ToolsSandboxMemberRole;
    readonly callId: string;
    readonly turnId: string | null;
    /** The attempt of the turn that orders the call. Only the one that runs the turn starts commands: any other is refused with STALE_EPOCH. */
    readonly turnAttempt?: string;
    readonly workflowStep?: WorkflowStepOfCall;
    readonly sourceCallId: string;
    readonly name: string;
    readonly arguments: unknown;
    readonly executionClass: ToolsSandboxExecutionClass;
    readonly catalog: ToolsSandboxCatalog;
    readonly workspace?: ToolsSandboxWorkspace | null;
    readonly targetFolders?: readonly string[];
    readonly effectiveGrantsHash?: string | null;
    /** The tool definitions that `executionClass` comes from. Absent for a caller that sets the class itself. */
    readonly definitions?: ToolsSandboxTurnDefinitions;
    /** The caller must not change files (a read-only native task): a call that would run as a writer is refused. */
    readonly readOnlyCaller?: boolean;
    /** The journal, which is never cleaned up, keeps only a checksum of the arguments. */
    readonly checksumOnlyArguments?: boolean;
    /** Refused with STALE_EPOCH unless this worker has the channel with exactly this epoch: a newer one ended the script. */
    readonly ownLeaseEpoch?: number;
    /** Refused with STALE_EPOCH if another worker took the channel since this epoch. This worker may advance its own one. */
    readonly heldLeaseEpoch?: number;
    /** Called once, when the call is recorded and before it is sent. */
    readonly onSend?: (channel: ToolsSandboxScriptChannel) => void;
    /** The caller is a Workflow script: the provider gives the complete result, not the short one for a model. */
    readonly resultForm?: "script";
    readonly signal?: AbortSignal;
}

/** What the call of a script gives its runner: the messages to the script, on the channel that the call was sent on. */
export interface ToolsSandboxScriptChannel {
    readonly leaseEpoch: number;
    exchange(message: ToolsSandboxScriptMessage, signal: AbortSignal): Promise<ToolsSandboxScriptReply>;
}

/** What the journal keeps in place of the arguments of such a call. No real arguments can hold their own hash. */
const checksumOnlyArguments = (inputHash: string): string => canonicalizeJsonRfc8785({ inputSha256: inputHash });

export const isChecksumOnlyArguments = (call: Pick<ManagedToolCallRecord, "argumentsCanonical" | "inputHash">): boolean =>
    call.argumentsCanonical === checksumOnlyArguments(call.inputHash);

/** The channel of a turn: only a worker that still has it may end the calls of the turn. */
export interface ToolsSandboxTurnChannel {
    readonly lifetimeId: string;
    readonly leaseEpoch: number;
}

export interface ReconcileOutstandingCallsInput {
    readonly sessionId: string;
    readonly role: ToolsSandboxMemberRole;
    readonly catalog: ToolsSandboxCatalog;
    readonly workspace?: ToolsSandboxWorkspace | null;
    /** Currently admitted tool names at this turn boundary; background job_running calls outside this set are cancelled. */
    readonly admittedToolNames?: ReadonlySet<string>;
    readonly signal?: AbortSignal;
    /** The name of the turn that starts. It waits for the open writes of its own earlier attempt, unless their end was ordered. */
    readonly turnId?: string;
    /** Asked before each look: whether to stop waiting. Then the call stays open for the next one who asks. */
    readonly giveUp?: () => boolean;
}

export interface ReconcileOutstandingCallsResult {
    /** Another worker has the channel, so this one runs no turn. Nothing else holds a turn back. */
    readonly blocked: boolean;
    readonly code?: "STALE_EPOCH";
    /** The calls that ended, as their rows say it. */
    readonly resolved: readonly ReconciledCallEntry[];
    /** The writes without a result that still hold their checkouts, open or closed: something of them may still run. */
    readonly runningCalls?: readonly ManagedToolCallRecord[];
}

/** No pod answers for this call any more: it is lost, or the sandbox has none. */
function isPodGoneError(err: unknown): boolean {
    return isNoAllocationReconcileError(err) || (isToolsSandboxProviderError(err) && err.code === "ALLOCATION_LOST");
}

function isNoAllocationReconcileError(err: unknown): boolean {
    return err instanceof ToolsSandboxError
        && err.code === "INVALID_INPUT"
        && (err.details as { noAllocation?: unknown } | undefined)?.noAllocation === true;
}

const stoppingError = (sandboxId: string) => new ToolsSandboxError({
    code: "SANDBOX_BUSY",
    retryable: true,
    message: `Sandbox "${sandboxId}" compute is currently stopping; retry shortly.`,
    details: { reason: "stopping" },
});

function isStoppingSandboxBusyError(err: unknown): boolean {
    if (!isToolsSandboxError(err) && !isToolsSandboxProviderError(err)) return false;
    if (err.code !== "SANDBOX_BUSY" || !err.retryable) return false;
    const details = (err as { details?: unknown }).details;
    return Boolean(details && typeof details === "object" && (details as { reason?: unknown }).reason === "stopping");
}

/** Detect a retryable SANDBOX_BUSY whose reason is 'stopped' (stop+cleanup finished mid-acquire/pre-record). */
function isStoppedSandboxBusyError(err: unknown): boolean {
    if (!isToolsSandboxError(err) && !isToolsSandboxProviderError(err)) return false;
    if (err.code !== "SANDBOX_BUSY" || !err.retryable) return false;
    const details = (err as { details?: unknown }).details;
    return Boolean(details && typeof details === "object" && (details as { reason?: unknown }).reason === "stopped");
}

async function waitAbortable(ms: number, signal?: AbortSignal): Promise<void> {
    if (ms <= 0 || signal?.aborted) return;
    await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
        const onAbort = () => {
            clearTimeout(timer);
            resolve();
        };
        signal?.addEventListener("abort", onAbort, { once: true });
    });
}

/** Who asks, and with what: the fresh channel of a second look needs the same. */
interface AskTarget {
    readonly catalog: ToolsSandboxCatalog;
    readonly workspace?: ToolsSandboxWorkspace | null;
    readonly ownLeaseEpoch?: number;
    readonly signal?: AbortSignal;
    /** The turn that asks has ended, so no further look starts. The one that is under way may end. */
    readonly giveUp?: () => boolean;
    /** The caller asked for the end of the call itself, just before. */
    readonly cancelled?: boolean;
}

export class ToolsSandboxDispatcher {
    private readonly _providers: ToolsSandboxProviderRegistry | ToolsSandboxProviderRegistryView;
    private readonly _authority: ToolsSandboxAuthorityStore;
    private readonly _journal: ManagedToolCallJournalStore;
    private readonly _writerLeases: ToolsSandboxWriterLeaseStore;
    private readonly _ownerId: string;
    private readonly _lookupPollIntervalMs: number;
    private readonly _lookupPollMaxMs: number;
    private readonly _lookTimeoutMs: number;
    private readonly _stopPollMaxMs: number;
    private readonly _acquireStoppingMaxWaitMs: number;
    private readonly _acquireStoppingPollMs: number;
    private readonly _releaseStoppedSandbox?: (sandboxId: string) => void;
    private readonly _acquireBusyMaxRetries: number;
    private readonly _acquireBusyMaxDelayMs: number;
    private readonly _acquireBusyMaxTotalMs: number;
    private readonly _channels = new Map<string, CachedChannelHandle>();
    /** Remember last acquired (catalogDigest, workspaceRevision) across notifyDehydrated on the same worker. */
    private readonly _lastChannelMeta = new Map<string, { catalogDigest: string; workspaceRevision: string | null }>();
    /** By the signal of a turn: the channel that its calls had. It stays when the handle is dropped, for example after a transport error. */
    private readonly _channelsByTurn = new WeakMap<AbortSignal, ToolsSandboxTurnChannel>();
    /** Single-flight acquire map keyed by (sessionId, lifetimeId, role). */
    private readonly _inFlightAcquires = new Map<string, Promise<{ row: ToolsSandboxAuthorityBindingRow; cached: CachedChannelHandle }>>();
    /** Catalog/workspace metadata per in-flight acquire so unrelated callers do not inherit an error from another catalog. */
    private readonly _inFlightAcquireMeta = new WeakMap<
        Promise<{ row: ToolsSandboxAuthorityBindingRow; cached: CachedChannelHandle }>,
        { catalogDigest: string; workspaceRevision: string | null }
    >();
    /** How many `invoke()` calls run now for one caller signal. Each agent turn has its own signal. */
    private readonly _runningCallsBySignal = new WeakMap<AbortSignal, Set<DispatchManagedCallInput>>();
    /** By session: the pod whose restart its running turn was told. */
    private readonly _restartTold = new Map<string, { lifetimeId: string; allocationId: string }>();
    /** Cancel marks that are not in their rows yet. Only for the shutdown, which closes the database: a call waits for its own mark. */
    private readonly _pendingCancelMarks = new Set<Promise<void>>();
    /** Providers that listed a profile before: one that is not in the list any more was removed. */
    private readonly _providersWithProfiles = new Set<string>();
    private readonly _moveToBackgroundTimeoutMs = 10_000;

    // TLA+: docs/formal/tools-sandbox/ToolsSandboxLifecycle.tla ProviderPublishProfileRevision, BeginToolsSandboxAcquire
    private async _resolveCurrentProfileRevision(
        providerId: string,
        profileId: string,
        opts?: {
            hadPriorLifecycle?: boolean;
            currentRevision?: string;
            lifetime?: ToolsSandboxMode;
            pinnedSnapshot?: ToolsSandboxProfileSnapshot | null;
        },
    ): Promise<{ revision: string | null; snapshot: ToolsSandboxProfileSnapshot | null }> {
        const provider = this._providers.get(providerId);
        if (!provider) {
            throw new ToolsSandboxProviderError({
                code: "PROVIDER_UNAVAILABLE",
                retryable: true,
                message: `ToolsSandbox provider "${providerId}" is not registered on this worker.`,
            });
        }
        // Prefer the pinned revision while it is still listed (matching worker.ts session open),
        // falling back to the first available entry for profileId.
        const lookupIn = (profiles: readonly ToolsSandboxProfile[]): ToolsSandboxProfile | undefined => {
            const available = profiles.filter((p) => p.profileId === profileId && p.available !== false);
            if (opts?.currentRevision) {
                const pinned = available.find((p) => p.revision === opts.currentRevision);
                if (pinned) return pinned;
            }
            return available[0];
        };

        // TLA+: docs/formal/tools-sandbox/ToolsSandboxCatalogDiscovery.tla ReadStoppedMintCandidate
        const fetchCaps = async (
            rev: string,
        ): Promise<ToolsSandboxExecutorCapabilities | null> => {
            if (typeof provider.getExecutorCapabilities !== "function") return null;
            return await provider.getExecutorCapabilities({
                providerId,
                profileId,
                profileRevision: rev,
            });
        };

        // TLA+: docs/formal/tools-sandbox/ToolsSandboxCatalogDiscovery.tla VerifyPinnedSnapshotCompatibility
        const evaluateCandidate = async (
            match: ToolsSandboxProfile,
            allProfiles: readonly ToolsSandboxProfile[],
        ): Promise<{ revision: string; snapshot: ToolsSandboxProfileSnapshot }> => {
            const candidateCaps = await fetchCaps(match.revision);
            const lifetime: ToolsSandboxMode = opts?.lifetime === "shared" ? "shared" : "dedicated";
            const { snapshot } = await verifyToolsSandboxProfileRepin({
                profileId,
                currentRevision: opts?.currentRevision,
                lifetime,
                pinnedSnapshot: opts?.pinnedSnapshot,
                candidate: match,
                allProfiles,
                candidateCaps,
                fetchCaps,
            });
            return {
                revision: match.revision,
                snapshot,
            };
        };

        const fresh = await provider.listProfiles();
        if (fresh.length > 0) this._providersWithProfiles.add(providerId);
        const match = lookupIn(fresh);
        if (match) return await evaluateCandidate(match, fresh);
        const listedWithId = fresh.some((p) => p.profileId === profileId);
        if (listedWithId) {
            throw new ToolsSandboxProviderError({
                code: "PROFILE_UNAVAILABLE",
                retryable: false,
                message: `Profile "${profileId}" is not available now on provider "${providerId}". Try again later; if it stays unavailable, ask the operator.`,
            });
        }
        if (this._providersWithProfiles.has(providerId) || opts?.hadPriorLifecycle) {
            throw new ToolsSandboxProviderError({
                code: "PROFILE_UNAVAILABLE",
                retryable: false,
                message: `Profile "${profileId}" was removed from provider "${providerId}"; start a new session (Dedicated) or create a new named sandbox (Shared).`,
            });
        }
        return { revision: null, snapshot: null };
    }

    constructor(opts: ToolsSandboxDispatcherOptions) {
        this._providers = opts.providers;
        this._authority = opts.authority;
        this._journal = opts.journal;
        this._writerLeases = opts.writerLeases;
        this._ownerId = opts.ownerId;
        this._lookupPollIntervalMs = opts.lookupPollIntervalMs ?? 50;
        this._lookupPollMaxMs = opts.lookupPollMaxMs ?? 10_000;
        this._lookTimeoutMs = opts.lookTimeoutMs ?? 30_000;
        // 3 s default handles graceful SIGTERM shutdowns (e.g. 2 s HTTP server drain)
        // without stalling the turn if a process ignores SIGTERM.
        this._stopPollMaxMs = opts.stopPollMaxMs ?? 3_000;
        // Three bounded reconcile tries over 45 s (immediate, +15 s, +30 s).
        // Bounded wait up to 45 s while compute_state === 'stopping'.
        this._acquireStoppingMaxWaitMs = opts.acquireStoppingMaxWaitMs ?? 45_000;
        this._acquireStoppingPollMs = opts.acquireStoppingPollMs ?? 250;
        this._releaseStoppedSandbox = opts.releaseStoppedSandbox;
        this._acquireBusyMaxRetries = (opts as { acquireBusyMaxRetries?: number }).acquireBusyMaxRetries ?? 2;
        this._acquireBusyMaxDelayMs = (opts as { acquireBusyMaxDelayMs?: number }).acquireBusyMaxDelayMs ?? 2_000;
        this._acquireBusyMaxTotalMs = (opts as { acquireBusyMaxTotalMs?: number }).acquireBusyMaxTotalMs ?? 5_000;
    }

    private _channelCacheKey(sessionId: string, lifetimeId: string, role: ToolsSandboxMemberRole): string {
        return `${sessionId}\0${lifetimeId}\0${role}`;
    }

    drainChannel(sessionId: string, lifetimeId: string, role: ToolsSandboxMemberRole): void {
        this._channels.delete(this._channelCacheKey(sessionId, lifetimeId, role));
    }

    invalidateSession(sessionId: string): void {
        for (const key of [...this._channels.keys()]) {
            if (key.startsWith(`${sessionId}\0`)) this._channels.delete(key);
        }
        for (const key of [...this._lastChannelMeta.keys()]) {
            if (key.startsWith(`${sessionId}\0`)) this._lastChannelMeta.delete(key);
        }
    }

    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCatalogDiscovery.tla AcquireInvokeAndNegotiateCatalog, ReconcileLookupOrCancelWithoutDiscovery
    private async _acquireChannel(opts: Parameters<ToolsSandboxDispatcher["_acquireAnyChannel"]>[0])
        : Promise<{ row: ToolsSandboxAuthorityBindingRow; cached: CachedChannelHandle }> {
        const { ownLeaseEpoch } = opts;
        if (ownLeaseEpoch === undefined) {
            const channel = await this._acquireAnyChannel(opts);
            // An exact epoch can be the one of another worker, which is only read. A turn that ended learns nothing more.
            if (opts.signal && !opts.signal.aborted && opts.requireExactHolderEpoch === undefined) {
                const { lifetimeId, leaseEpoch } = channel.cached.member;
                const known = this._channelsByTurn.get(opts.signal);
                if (known?.lifetimeId !== lifetimeId || known.leaseEpoch < leaseEpoch) this._channelsByTurn.set(opts.signal, { lifetimeId, leaseEpoch });
            }
            return channel;
        }
        const acquired = await this._acquireAnyChannel(opts.intent === "reconcile"
            ? { ...opts, requireExactHolderEpoch: opts.requireExactHolderEpoch ?? ownLeaseEpoch }
            : { ...opts, heldLeaseEpoch: ownLeaseEpoch });
        // It can change while this waits.
        this._requireOwnEpoch(acquired.cached.member.leaseEpoch, opts);
        return acquired;
    }

    private _requireOwnEpoch(epoch: number, { role, ownLeaseEpoch }: { readonly role: ToolsSandboxMemberRole; readonly ownLeaseEpoch?: number }): void {
        if (ownLeaseEpoch === undefined || epoch === ownLeaseEpoch) return;
        throw new ToolsSandboxProviderError({
            code: "STALE_EPOCH",
            retryable: TOOLS_SANDBOX_PROVIDER_ERROR_RETRYABLE.STALE_EPOCH,
            message: `Channel (${role}) has epoch ${epoch} now, and epoch ${ownLeaseEpoch} is over.`,
        });
    }

    private async _acquireAnyChannel(opts: {
        sessionId: string;
        role: ToolsSandboxMemberRole;
        catalog: ToolsSandboxCatalog;
        workspace?: ToolsSandboxWorkspace | null;
        /** What `catalog` belongs to. If the sandbox runs other definitions, its own tool list is used. */
        definitions?: ToolsSandboxTurnDefinitions;
        intent?: ToolsSandboxAcquireIntent;
        forceReacquire?: boolean;
        /** Exact-holder zero-takeover reconcile fence — never steals ownership or bumps epoch. */
        requireExactHolderEpoch?: number;
        /** For `invoke`: refused if another worker took the channel since this epoch. */
        heldLeaseEpoch?: number;
        /** Only the channel with exactly this epoch, and never advances it. A newer one of the same worker is another channel for a script. */
        ownLeaseEpoch?: number;
        /** Takes the channel from another worker only while this holds. */
        workflowStep?: WorkflowStepOfCall;
        /** The session and the sandbox that the caller may start. What follows takes its lock for exactly this lifetime. */
        expected?: { readonly lifetimeId: string; readonly sandboxId: string };
        signal?: AbortSignal;
    }): Promise<{ row: ToolsSandboxAuthorityBindingRow; cached: CachedChannelHandle }> {
        const acquireIntent: ToolsSandboxAcquireIntent = opts.intent ?? "invoke";
        // TLA+: docs/formal/tools-sandbox/ToolsSandboxDefinitionDrift.tla Acquire
        const catalogOf = async (running: Pick<CachedChannelHandle, "binding" | "definitionsDigest">) =>
            (await otherDefinitions(opts.definitions, running))?.catalog ?? opts.catalog;
        const row = await this._authority.requireSessionSandboxBinding(opts.sessionId);
        if (row.kind === "null" || !row.sandboxId) {
            throw new ToolsSandboxError({
                code: "INVALID_INPUT",
                retryable: false,
                message: `Session "${opts.sessionId}" is a direct Worker (null) session, not managed.`,
            });
        }
        if (row.membershipState !== "active") {
            throw new ToolsSandboxError({
                code: "SANDBOX_DETACHED",
                retryable: false,
                message: `Session "${opts.sessionId}" membership is ${row.membershipState}.`,
            });
        }
        if (opts.expected && (opts.expected.lifetimeId !== row.lifetimeId || opts.expected.sandboxId !== row.sandboxId)) {
            throw new ToolsSandboxError({ code: "SANDBOX_DETACHED", retryable: false, message: "The session changed meanwhile. Its sandbox was not started." });
        }

        const cacheKey = this._channelCacheKey(row.sessionId, row.lifetimeId, opts.role);
        const existing = this._channels.get(cacheKey);
        const requestedWsRev = opts.workspace ? opts.workspace.revision : null;
        const activeEpoch = opts.role === "agent" ? row.agentLeaseEpoch : row.controlLeaseEpoch;
        const activeStartId = opts.role === "agent" ? row.agentStartId : row.controlStartId;
        // Before anything changes: an old script must not touch the channel that this worker has now.
        this._requireOwnEpoch(activeEpoch, opts);
        // A cached handle is NEVER live if the sandbox transitioned out of
        // 'running' (e.g. another Shared member reported that the pod is lost, or compute stopped)
        // or changed allocationId. Uses folded fields from requireSessionSandboxBinding (zero extra query!).
        let sbAllowsCached = true;
        if (existing) {
            if (row.sandboxComputeState !== undefined) {
                sbAllowsCached = row.sandboxComputeState === "running"
                    && row.sandboxAllocationId === existing.binding.allocationId;
            } else {
                const sbFallback = await this._authority.getToolsSandbox(row.sandboxId);
                sbAllowsCached = !sbFallback
                    || (sbFallback.computeState === "running" && sbFallback.allocationId === existing.binding.allocationId);
            }
        }
        const existingIsLive = Boolean(
            existing
            && sbAllowsCached
            && existing.member.leaseEpoch === activeEpoch
            && activeStartId !== null
            && existing.handle.startId === activeStartId,
        );
        // Drop any stale cached channel handle immediately (e.g. after compute stop bumped epochs
        // or cleared startId) so old allocation handles are never retained even if re-acquire throws SANDBOX_BUSY.
        if (existing && !existingIsLive) {
            this._channels.delete(cacheKey);
        }

        // Reconcile-intent path (lookup, cancel, readOutput, reconcileRunningJobs, reconcileOutstandingCalls):
        //  - A live cached invoke handle may serve lookup/cancel/readOutput with 0 new acquires regardless of catalog.
        //  - Otherwise acquire with intent="reconcile", skip catalog validation/negotiation, and NEVER cache as an invoke handle.
        if (acquireIntent === "reconcile") {
            if (!opts.forceReacquire && existing && existingIsLive) {
                return { row, cached: existing };
            }
            // TLA+: docs/formal/tools-sandbox/ToolsSandboxMembers.tla Asks, Cancels
            const signal = opts.signal ?? new AbortController().signal;
            // Pass intent="reconcile" so beginToolsSandboxAcquire NEVER mints an allocation when absent.
            // When requireExactHolderEpoch is set, enforce exact (ownerId, epoch) with ZERO takeover
            // and ZERO DB mutation (read-only reconcile, never calling completeToolsSandboxAcquire).
            // Reconcile never validates the caller's current catalog so work on existing calls never depends on it.
            const exactHolderMode = opts.requireExactHolderEpoch !== undefined;
            const intent = await this._authority.beginToolsSandboxAcquire({
                sessionId: row.sessionId,
                lifetimeId: row.lifetimeId,
                role: opts.role,
                ownerId: this._ownerId,
                forceEpochAdvance: false,
                intent: "reconcile",
                ...(exactHolderMode ? { expectedLeaseEpoch: opts.requireExactHolderEpoch } : {}),
                ...(opts.workflowStep ? { workflowStep: opts.workflowStep } : {}),
            });
            let acquired: ToolsSandboxManagedHandle;
            try {
                acquired = await this._inTime((acquireSignal) => this._providers.acquire({
                    binding: intent.binding,
                    member: intent.member,
                    ...(opts.workspace ? { workspace: foldersForSandboxProvider(opts.workspace) } : {}),
                    catalog: opts.catalog,
                    intent: "reconcile",
                    signal: acquireSignal,
                }), signal, "The channel to the sandbox");
            } catch (err) {
                if (isToolsSandboxProviderError(err) && err.code === "ALLOCATION_LOST") {
                    // If another worker took over while this read-only re-check was in flight,
                    // yield with STALE_EPOCH instead of mutating state on behalf of a superseded worker.
                    if (exactHolderMode) {
                        await this._verifyCurrentChannelAuthority(
                            row.sessionId,
                            row.lifetimeId,
                            opts.role,
                            opts.requireExactHolderEpoch!,
                            true,
                        );
                    }
                    // If compute never finished starting (state still 'starting': e.g. quota full or image pull),
                    // report NO loss and surface the clean no-allocation refusal so callers treat it as notStarted/expired.
                    const sbNow = await this._authority.getToolsSandbox(intent.binding.sandboxId);
                    if (sbNow && sbNow.computeState === "starting") {
                        throw new ToolsSandboxError({
                            code: "INVALID_INPUT",
                            retryable: false,
                            message: `Sandbox "${intent.binding.sandboxId}" is still starting and has no running allocation to reconcile.`,
                            details: { noAllocation: true },
                        });
                    }
                    await this._reportAllocationLostSafe(intent.binding.sandboxId, intent.binding.allocationId);
                }
                throw err;
            }
            if (exactHolderMode) {
                await this._verifyCurrentChannelAuthority(
                    row.sessionId,
                    row.lifetimeId,
                    opts.role,
                    opts.requireExactHolderEpoch!,
                    true,
                );
                const freshRow = await this._authority.requireSessionSandboxBinding(opts.sessionId);
                return {
                    row: freshRow,
                    cached: {
                        ...definitionsOfStart(intent),
                        member: intent.member,
                        handle: acquired,
                        catalogDigest: acquired.catalogDigest,
                        workspaceRevision: acquired.workspaceRevision,
                    },
                };
            }
            await this._authority.completeToolsSandboxAcquire({
                sandboxId: intent.binding.sandboxId,
                sessionId: row.sessionId,
                lifetimeId: row.lifetimeId,
                role: opts.role,
                leaseEpoch: intent.member.leaseEpoch,
                allocationId: intent.binding.allocationId,
                startId: acquired.startId,
                workspaceRevision: acquired.workspaceRevision,
                intent: "reconcile",
            });
            // Refresh _lastChannelMeta from non-null reconcile digest and evict any superseded cached invoke handle.
            if (acquired.catalogDigest !== null) {
                this._lastChannelMeta.set(cacheKey, {
                    catalogDigest: acquired.catalogDigest,
                    workspaceRevision: acquired.workspaceRevision,
                });
            }
            if (existing && (existing.member.leaseEpoch < intent.member.leaseEpoch
                || (acquired.catalogDigest !== null && existing.catalogDigest !== acquired.catalogDigest))) {
                this._channels.delete(cacheKey);
            }
            const freshRow = await this._authority.requireSessionSandboxBinding(opts.sessionId);
            return {
                row: freshRow,
                cached: {
                    ...definitionsOfStart(intent),
                    member: intent.member,
                    handle: acquired,
                    catalogDigest: acquired.catalogDigest,
                    workspaceRevision: acquired.workspaceRevision,
                },
            };
        }

        // The channel knows the folders of its pod. With an optional folder that is back, each command of the agent asks for the pod
        // again: a Dedicated pod gets the folder when nothing runs in it any more.
        const fits = (pod: string | null): boolean => {
            const optional = onlyOptionalFoldersDiffer(pod, requestedWsRev);
            return pod === requestedWsRev || (optional !== null && (!optional.back || row.kind === "shared" || opts.role === "control"));
        };
        if (!opts.forceReacquire
            && existing
            && existingIsLive
            && existing.catalogDigest === (await catalogOf(existing)).digest
            && fits(existing.workspaceRevision)) {
            return { row, cached: existing };
        }
        if (existing && existingIsLive) {
            this._channels.delete(cacheKey);
        }

        // Single-flight concurrent invoke acquires for the same (sessionId, lifetimeId, role).
        // A caller with a DIFFERENT catalog waits for the in-flight acquire to settle, does NOT inherit
        // an error from another catalog, and then re-reads the cache inside doAcquire so any
        // catalog change forces an epoch advance.
        while (!opts.forceReacquire) {
            const inFlight = this._inFlightAcquires.get(cacheKey);
            if (!inFlight) break;
            const inFlightMeta = this._inFlightAcquireMeta.get(inFlight);
            let res: { row: ToolsSandboxAuthorityBindingRow; cached: CachedChannelHandle } | null = null;
            let inFlightErr: unknown = null;
            try {
                res = await inFlight;
            } catch (err) {
                inFlightErr = err;
            }
            if (res) {
                if (res.cached.catalogDigest === (await catalogOf(res.cached)).digest
                    && (inFlightMeta?.workspaceRevision === requestedWsRev || fits(res.cached.workspaceRevision))) {
                    return res;
                }
                continue;
            }
            if (inFlightErr !== null) {
                if (inFlightMeta
                    && inFlightMeta.catalogDigest === opts.catalog.digest
                    && inFlightMeta.workspaceRevision === requestedWsRev) {
                    throw inFlightErr;
                }
                continue;
            }
        }

        // TLA+: docs/formal/tools-sandbox/ToolsSandboxMembers.tla TakeChannel
        const doAcquire = async (): Promise<{ row: ToolsSandboxAuthorityBindingRow; cached: CachedChannelHandle }> => {
            // Validate catalog.ref, catalog.digest, and optional catalog.tools
            // BEFORE advancing any channel lease epoch or calling a provider.
            const validatedCatalog = validateToolsSandboxCatalog(opts.catalog);
            // Re-read cached handle & last channel metadata AFTER awaiting any in-flight acquire!
            const latestExisting = this._channels.get(cacheKey);
            const prevMeta = latestExisting ?? this._lastChannelMeta.get(cacheKey);
            const effectiveActiveEpoch = Math.max(activeEpoch, latestExisting?.member.leaseEpoch ?? 0);
            const expectedCatalog = latestExisting ? await catalogOf(latestExisting) : validatedCatalog;
            const catalogOrWsChanged = Boolean(
                prevMeta && (prevMeta.catalogDigest !== expectedCatalog.digest
                    || (prevMeta.workspaceRevision !== requestedWsRev && !onlyOptionalFoldersDiffer(prevMeta.workspaceRevision, requestedWsRev))),
            );
            const signal = opts.signal ?? new AbortController().signal;

            const sleepAbortable = (ms: number): Promise<void> => {
                if (ms <= 0) return Promise.resolve();
                return new Promise((resolve, reject) => {
                    if (signal.aborted) {
                        const abortErr = new Error("The operation was aborted.");
                        abortErr.name = "AbortError";
                        reject(abortErr);
                        return;
                    }
                    const onAbort = () => {
                        clearTimeout(timer);
                        const abortErr = new Error("The operation was aborted.");
                        abortErr.name = "AbortError";
                        reject(abortErr);
                    };
                    const timer = setTimeout(() => {
                        signal.removeEventListener("abort", onAbort);
                        resolve();
                    }, ms);
                    signal.addEventListener("abort", onAbort, { once: true });
                });
            };

            // Share one start time and one attempt counter across the initial attempt and the single
            // force-epoch retry so the busy wait stays within 3 attempts and 5 s in total.
            const busyStartedAt = Date.now();
            let busyRetries = 0;
            let totalAcquireAttempts = 0;
            const maxTotalAcquireAttempts = this._acquireBusyMaxRetries + 1;

            // This command stopped a pod because its folders changed. It does not do that twice for an optional one.
            let stoppedForFolders = false;

            const attemptAcquire = async (forceEpochAdvance: boolean, triesAgain: (err: unknown) => boolean): Promise<{
                intent: BeginToolsSandboxAcquireResult;
                acquired: ToolsSandboxManagedHandle;
                newRevision?: CachedChannelHandle["newRevision"];
            }> => {
                // When about to mint a NEW allocation, read the provider's current revision of profile_id, so
                // the minting transaction repins under the sandbox lock. An incompatible or removed profile
                // refuses here, before there is an allocation.
                // A running allocation (allocationId !== null) is NEVER repinned.
                let repinProfileRevision: string | null = null;
                let repinProfileSnapshot: ToolsSandboxProfileSnapshot | null = null;
                const sbPreMint = await this._authority.getToolsSandbox(row.sandboxId!);
                const willMint = Boolean(
                    sbPreMint
                    && sbPreMint.allocationId === null
                    && sbPreMint.computeState !== "deleting"
                    && sbPreMint.computeState !== "deleted"
                    && sbPreMint.computeState !== "stopping"
                    && sbPreMint.computeState !== "preparing",
                );
                if (willMint && sbPreMint) {
                    const hadPriorLifecycle = Boolean((sbPreMint as { lastStoppedAt?: unknown }).lastStoppedAt);
                    const resolved = await this._resolveCurrentProfileRevision(
                        sbPreMint.providerId,
                        sbPreMint.profileId,
                        {
                            hadPriorLifecycle,
                            currentRevision: sbPreMint.profileRevision,
                            lifetime: sbPreMint.lifetime,
                            pinnedSnapshot: sbPreMint.profileSnapshot ?? null,
                        },
                    );
                    repinProfileRevision = resolved.revision;
                    repinProfileSnapshot = resolved.snapshot;
                }

                // TLA+: docs/formal/session-consistency/TurnConsistency.tla BeginSandboxAcquire
                // TLA+: docs/formal/tools-sandbox/ToolsSandboxMembers.tla TakeChannel
                // Fence expectedProfileRevision inside the mint transaction.
                const intent = await this._authority.beginToolsSandboxAcquire({
                    sessionId: row.sessionId,
                    lifetimeId: row.lifetimeId,
                    role: opts.role,
                    ownerId: this._ownerId,
                    forceEpochAdvance: forceEpochAdvance && opts.ownLeaseEpoch === undefined,
                    ...(opts.heldLeaseEpoch !== undefined ? { expectedLeaseEpoch: opts.heldLeaseEpoch } : {}),
                    ...(willMint && sbPreMint ? { expectedProfileRevision: sbPreMint.profileRevision } : {}),
                    ...(repinProfileRevision ? { repinProfileRevision } : {}),
                    ...(repinProfileSnapshot ? { repinProfileSnapshot } : {}),
                    ...(opts.workspace !== undefined ? { folders: { revision: sandboxFoldersRevision(opts.workspace), workspace: opts.workspace, stoppedBefore: stoppedForFolders } } : {}),
                    ...(opts.workflowStep ? { workflowStep: opts.workflowStep } : {}),
                });

                // Rebuild catalog.ref cleanly with buildToolsSandboxCatalogRef
                // (never substring replace, which corrupts profileId/SDK version on short revisions).
                const buildEffectiveCatalog = async (curIntent: BeginToolsSandboxAcquireResult): Promise<ToolsSandboxCatalog> => {
                    const runningCatalog = await catalogOf(definitionsOfStart(curIntent));
                    if (runningCatalog !== opts.catalog) return validateToolsSandboxCatalog(runningCatalog);
                    const { ref } = validatedCatalog;
                    const { profileId, profileRevision } = curIntent.binding;
                    const suffixAfter = (revision: string): string | null => {
                        const prefix = `${buildToolsSandboxCatalogRef(profileId, revision)}:`;
                        return ref.startsWith(prefix) ? ref.slice(prefix.length) : null;
                    };
                    // The start can be of another member, with another version than the one that the caller read before.
                    const namesOther = ref.startsWith(`${profileId}:`) && suffixAfter(profileRevision) === null;
                    if (!curIntent.repinnedFromRevision && !namesOther) return validatedCatalog;
                    const suffix = (curIntent.repinnedFromRevision ? suffixAfter(curIntent.repinnedFromRevision) : null) ?? (namesOther ? ref.slice(ref.lastIndexOf(":") + 1) : opts.role);
                    return { ...validatedCatalog, ref: buildToolsSandboxCatalogRef(profileId, profileRevision, suffix) };
                };
                let effectiveCatalog: ToolsSandboxCatalog | null = null;
                // A pod that runs keeps the folders of its start, also when an optional one came or went since.
                const podWorkspace = opts.workspace && foldersOfPod(opts.workspace, intent.sandbox?.podWorkspace);

                while (true) {
                    totalAcquireAttempts += 1;
                    try {
                        effectiveCatalog ??= await buildEffectiveCatalog(intent);
                        // TLA+: docs/formal/tools-sandbox/ToolsSandboxCatalogDiscovery.tla ProviderAllocateAfterMint
                        const raw = await this._providers.acquire({
                            binding: intent.binding,
                            member: intent.member,
                            ...(podWorkspace ? { workspace: foldersForSandboxProvider(podWorkspace) } : {}),
                            catalog: effectiveCatalog,
                            intent: "invoke",
                            signal,
                        });
                        negotiateToolsSandboxCatalog({
                            requestedCatalog: effectiveCatalog,
                            requestedWorkspaceRevision: podWorkspace?.revision ?? null,
                            handle: raw,
                        });
                        const now = new Set(repinProfileSnapshot?.tools ?? []);
                        return {
                            intent,
                            acquired: raw,
                            ...(intent.repinnedFromRevision
                                ? { newRevision: { goneTools: (sbPreMint?.profileSnapshot?.tools ?? []).filter((name) => !now.has(name)) } }
                                : {}),
                        };
                    } catch (err) {
                        if (isToolsSandboxProviderError(err) && err.code === "ALLOCATION_LOST") {
                            // TLA+: docs/formal/tools-sandbox/ToolsSandboxStart.tla HearsLoss
                            // Another one gave this pod up before. So this waits for the release, as for any stop, and starts the next pod.
                            if (await this._reportAllocationLost(intent.binding.sandboxId, intent.binding.allocationId) === false) throw stoppingError(intent.binding.sandboxId);
                            throw err;
                        }
                        // The provider refused the start for good, or this attempt made the allocation and cannot read its definitions.
                        // The provider can know the allocation, so only the normal stop with its release gives it up.
                        // STALE_EPOCH: another attempt has the start now.
                        // TLA+: docs/formal/tools-sandbox/ToolsSandboxStart.tla Refused, Stale, ToolsRefused
                        if (!triesAgain(err) && ((willMint && effectiveCatalog === null)
                            || (isToolsSandboxProviderError(err) && !err.retryable && err.code !== "STALE_EPOCH"))) {
                            await this._reportAllocationLost(intent.binding.sandboxId, intent.binding.allocationId, true).catch(() => {});
                        }
                        // Short bounded abort-aware retry on retryable SANDBOX_BUSY honoring retryAfterMs,
                        // sharing one start time and attempt budget across the initial attempt and force-epoch retry.
                        // retryAfterMs on an acquire PROVIDER_UNAVAILABLE is not honoured by the SDK in version 1.
                        if (isToolsSandboxProviderError(err) && err.code === "SANDBOX_BUSY" && err.retryable) {
                            const elapsed = Date.now() - busyStartedAt;
                            const remaining = this._acquireBusyMaxTotalMs - elapsed;
                            if (!signal.aborted
                                && busyRetries < this._acquireBusyMaxRetries
                                && totalAcquireAttempts < maxTotalAcquireAttempts
                                && remaining > 0) {
                                const requestedDelay = typeof err.retryAfterMs === "number" && Number.isFinite(err.retryAfterMs)
                                    ? Math.max(50, Math.round(err.retryAfterMs))
                                    : 250;
                                const delayMs = Math.min(this._acquireBusyMaxDelayMs, remaining, requestedDelay);
                                busyRetries += 1;
                                await sleepAbortable(delayMs);
                                continue;
                            }
                            // Retries exhausted: enrich message for agent role so the model sees
                            // tools_sandbox_cancel_call and any blocking calls/shells.
                            if (opts.role === "agent" && !err.message.includes(MANAGED_SANDBOX_CANCEL_CALL_TOOL)) {
                                let runningNote = "";
                                if (this._journal.listRunningJobCalls) {
                                    const running = await this._journal.listRunningJobCalls({
                                        sandboxId: intent.binding.sandboxId,
                                        lifetimeId: row.lifetimeId,
                                        role: opts.role,
                                    }).catch(() => []);
                                    if (running.length > 0) {
                                        runningNote = ` Blocking journaled calls: ${running.map((c) => `${c.toolName}(${c.callId})`).join(", ")}.`;
                                    }
                                }
                                throw new ToolsSandboxProviderError({
                                    code: "SANDBOX_BUSY",
                                    retryable: true,
                                    ...(err.retryAfterMs !== undefined ? { retryAfterMs: err.retryAfterMs } : {}),
                                    message: `${err.message}${runningNote} Use ${MANAGED_SANDBOX_CANCEL_CALL_TOOL} to cancel the blocking call(s) or background shell(s), then retry.`,
                                });
                            }
                        }
                        throw err;
                    }
                }
            };

            // Bounded abort-aware wait while
            // `compute_state === 'stopping'` (default up to 45 s) AND immediate 0 ms retry when a concurrent
            // stop+cleanup transitioned `running -> stopping -> stopped` before `completeToolsSandboxAcquire`.
            const stoppingWaitStartedAt = Date.now();
            let stoppingPollDelayMs = Math.max(10, this._acquireStoppingPollMs);
            let stoppedImmediateRetries = 0;
            const initialForceAdvance = catalogOrWsChanged;
            let intent!: BeginToolsSandboxAcquireResult;
            let acquired!: ToolsSandboxManagedHandle;
            let newRevision: CachedChannelHandle["newRevision"];
            while (true) {
                try {
                    // One more try on a newer epoch, with the same pod.
                    const canRetryCatalogMismatch = (err: unknown) => effectiveActiveEpoch > 0 && isToolsSandboxProviderError(err) && err.code === "CATALOG_MISMATCH";
                    try {
                        ({ intent, acquired, newRevision } = await attemptAcquire(initialForceAdvance, canRetryCatalogMismatch));
                    } catch (err) {
                        // Whenever an active epoch already exists and an acquire
                        // hits CATALOG_MISMATCH — whether cold reconnect (!initialForceAdvance) OR a live-turn
                        // catalog change whose newly committed E+1 was raced by the read-only observer's
                        // reconcile acquire before reaching the provider (initialForceAdvance === true) —
                        // retry ONCE with forceEpochAdvance=true (bounded to 1 retry). Genuine unsupported
                        // catalogs still fail closed with CATALOG_MISMATCH on the advanced epoch.
                        if (!canRetryCatalogMismatch(err)) throw err;
                        ({ intent, acquired, newRevision } = await attemptAcquire(true, () => false));
                    }

                    // TLA+: docs/formal/session-consistency/TurnConsistency.tla CompleteSandboxAcquire
                    await this._authority.completeToolsSandboxAcquire({
                        sandboxId: intent.binding.sandboxId,
                        sessionId: row.sessionId,
                        lifetimeId: row.lifetimeId,
                        role: opts.role,
                        leaseEpoch: intent.member.leaseEpoch,
                        allocationId: intent.binding.allocationId,
                        startId: acquired.startId,
                        workspaceRevision: acquired.workspaceRevision,
                        intent: "invoke",
                    });
                    break;
                } catch (err) {
                    if (isStoppedSandboxBusyError(err) && !signal.aborted && this._acquireStoppingMaxWaitMs > 0 && stoppedImmediateRetries < 4) {
                        stoppedImmediateRetries += 1;
                        if (Date.now() - stoppingWaitStartedAt < this._acquireStoppingMaxWaitMs) {
                            continue;
                        }
                    }
                    const stopped = isToolsSandboxError(err) ? (err.details as { stoppedForFolders?: unknown } | undefined)?.stoppedForFolders : undefined;
                    if (typeof stopped === "string") {
                        stoppedForFolders = true;
                        this._releaseStoppedSandbox?.(stopped);
                    }
                    if (isStoppingSandboxBusyError(err) && !signal.aborted && this._acquireStoppingMaxWaitMs > 0) {
                        const elapsed = Date.now() - stoppingWaitStartedAt;
                        const remaining = this._acquireStoppingMaxWaitMs - elapsed;
                        if (remaining > 0) {
                            await waitAbortable(Math.min(stoppingPollDelayMs, remaining), signal);
                            if (!signal.aborted) {
                                stoppingPollDelayMs = Math.min(stoppingPollDelayMs * 2, 1_000);
                                continue;
                            }
                        }
                    }
                    throw err;
                }
            }

            const freshRow = await this._authority.requireSessionSandboxBinding(opts.sessionId);
            const podWorkspace = opts.workspace && foldersOfPod(opts.workspace, intent.sandbox?.podWorkspace);
            const workspaceRevision = podWorkspace ? podWorkspace.revision : requestedWsRev;
            const cached: CachedChannelHandle = {
                ...definitionsOfStart(intent),
                member: intent.member,
                handle: acquired,
                catalogDigest: acquired.catalogDigest,
                workspaceRevision,
                ...(podWorkspace ? { podWorkspace } : {}),
                ...(newRevision ? { newRevision } : {}),
            };
            this._channels.set(cacheKey, cached);
            if (acquired.catalogDigest !== null) {
                this._lastChannelMeta.set(cacheKey, {
                    catalogDigest: acquired.catalogDigest,
                    workspaceRevision,
                });
            }
            return { row: freshRow, cached };
        };

        const promise = doAcquire();
        this._inFlightAcquireMeta.set(promise, {
            catalogDigest: opts.catalog.digest,
            workspaceRevision: requestedWsRev,
        });
        this._inFlightAcquires.set(cacheKey, promise);
        try {
            return await promise;
        } finally {
            if (this._inFlightAcquires.get(cacheKey) === promise) {
                this._inFlightAcquires.delete(cacheKey);
            }
        }
    }

    /**
     * Gives up a pod that is lost, or whose start failed for good. If that started the stop of its sandbox, the release starts at
     * once too, instead of with the next Cleanup pass. False: it changed nothing.
     */
    private async _reportAllocationLost(sandboxId: string, allocationId: string, startFailed = false): Promise<boolean | undefined> {
        const reported = await this._authority.reportToolsSandboxAllocationLost({ sandboxId, allocationId, ...(startFailed ? { startFailed } : { errorCode: "ALLOCATION_LOST" }) });
        if (reported?.transitioned) this._releaseStoppedSandbox?.(sandboxId);
        return reported?.transitioned;
    }

    /** Report confirmed allocation loss while containing CMS DB fences (SANDBOX_DETACHED/STALE_EPOCH). */
    private async _reportAllocationLostSafe(sandboxId: string, allocationId: string | null | undefined): Promise<void> {
        if (!allocationId) return;
        try {
            await this._reportAllocationLost(sandboxId, allocationId);
        } catch (reportErr) {
            if ((isToolsSandboxError(reportErr) && reportErr.code === "SANDBOX_DETACHED")
                || (isToolsSandboxProviderError(reportErr) && reportErr.code === "STALE_EPOCH")) {
                return;
            }
            throw reportErr;
        }
    }

    private async _verifyCurrentChannelAuthority(
        sessionId: string,
        lifetimeId: string,
        role: ToolsSandboxMemberRole,
        expectedLeaseEpoch: number,
        allowNewerSameOwnerEpoch = false,
    ): Promise<void> {
        const current = await this._authority.requireSessionSandboxBinding(sessionId);
        if (current.lifetimeId !== lifetimeId || current.membershipState !== "active") {
            throw new ToolsSandboxError({
                code: "SANDBOX_DETACHED",
                retryable: false,
                message: `Session "${sessionId}" is no longer an active member.`,
            });
        }
        const activeOwner = role === "agent" ? current.agentOwnerId : current.controlOwnerId;
        const activeEpoch = role === "agent" ? current.agentLeaseEpoch : current.controlLeaseEpoch;
        const epochMismatch = allowNewerSameOwnerEpoch
            ? activeEpoch < expectedLeaseEpoch
            : activeEpoch !== expectedLeaseEpoch;
        if ((typeof activeOwner === "string" && activeOwner !== this._ownerId) || epochMismatch) {
            throw new ToolsSandboxProviderError({
                code: "STALE_EPOCH",
                retryable: TOOLS_SANDBOX_PROVIDER_ERROR_RETRYABLE.STALE_EPOCH,
                message: `Channel (${role}) holder (${activeOwner ?? "none"}, epoch ${activeEpoch}) superseded (${this._ownerId}, epoch ${allowNewerSameOwnerEpoch ? ">=" : ""}${expectedLeaseEpoch}).`,
            });
        }
    }

    /**
     * Whether a call made with this signal still runs, from its start (the wait for the sandbox included) until it has a
     * result or an error. The Worker's CLI does not know these calls. Local and synchronous: never asks the provider.
     */
    hasRunningCall(signal: AbortSignal): boolean {
        return (this._runningCallsBySignal.get(signal)?.size ?? 0) > 0;
    }

    /**
     * A person's message reached the running turn: its commands that still wait answer now and go on in the background.
     * It uses only the channel that this worker has open, so it starts no pod. A provider without the call does nothing.
     */
    async moveWaitingCallsToBackground(sessionId: string, lifetimeId: string, turnSignal: AbortSignal): Promise<void> {
        // The copy of a skill is a step of a tool that waits for it.
        const callIds = [...this._runningCallsBySignal.get(turnSignal) ?? []].filter(({ sourceCallId }) => !sourceCallId.includes(SKILL_FILES_CALL)).map(({ callId }) => callId);
        if (callIds.length === 0) return;
        const open = this._channels.get(this._channelCacheKey(sessionId, lifetimeId, "agent"));
        await open?.handle.sandbox.moveToBackground?.(callIds, AbortSignal.any([turnSignal, AbortSignal.timeout(this._moveToBackgroundTimeoutMs)]));
    }

    /**
     * Atomically record call + reserve affected checkouts before dispatch,
     * invoke on the authorized channel, verify result ref + active ownership,
     * persist outcome, update writer reservations, and poll running jobs after
     * job-stopping tools.
     */
    async invoke(input: DispatchManagedCallInput): Promise<ToolsSandboxManagedResult> {
        const { signal } = input;
        if (!signal) return this._invokeCall(input);
        const running = this._runningCallsBySignal.get(signal) ?? new Set();
        this._runningCallsBySignal.set(signal, running.add(input));
        try {
            return await this._invokeCall(input);
        } finally {
            running.delete(input);
        }
    }

    private async _invokeCall(input: DispatchManagedCallInput): Promise<ToolsSandboxManagedResult> {
        // TLA+: docs/formal/session-consistency/TurnConsistency.tla ManagedToolDispatch
        // TLA+: docs/formal/workflow/tool-invocation/WorkflowToolInvocation.tla Bind, Callback, DeliverResult
        // TLA+: docs/formal/tools-sandbox/ToolsSandboxCatalogDiscovery.tla DispatchAdmittedCall
        const initialRow = await this._authority.requireSessionSandboxBinding(input.sessionId);
        if (initialRow.membershipState !== "active") {
            throw new ToolsSandboxError({
                code: "SANDBOX_DETACHED",
                retryable: false,
                message: `Session "${input.sessionId}" membership is ${initialRow.membershipState}.`,
            });
        }
        // Canonicalize arguments & compute inputHash BEFORE acquire/reservation.
        const toolArguments = sandboxToolArguments(input.name, input.arguments);
        const inputHash = computeToolsSandboxInputHash(input.name, toolArguments);
        const argumentsCanonical = input.checksumOnlyArguments ? checksumOnlyArguments(inputHash) : canonicalizeJsonRfc8785(toolArguments);
        const encodedSourceCallId = encodeToolsSandboxSourceCallId(input.sourceCallId);

        // If caller signal is already aborted before dispatch, fail immediately without recording or invoking!
        if (input.signal?.aborted) {
            throw new ToolsSandboxError({
                code: "PROVIDER_UNAVAILABLE",
                retryable: true,
                message: `Call "${input.callId}" was cancelled before dispatch.`,
            });
        }

        // What the call runs with: what the turn opened with, unless the sandbox started with other definitions since then.
        const opened = { catalog: input.catalog, effectiveGrantsHash: input.effectiveGrantsHash ?? null };
        let used: Pick<ToolsSandboxRunningDefinitions, "catalog"> & { readonly effectiveGrantsHash: string | null } = opened;
        // The locks are for the folders that the pod has. One that is away for a moment is still in it, and keeps its lock.
        let workspace = input.workspace;
        const contextFor = (executionClass: ToolsSandboxExecutionClass) => {
            const checkoutRefs = executionClass === "write"
                ? extractWritableCheckoutRefs(workspace, input.targetFolders)
                : [];
            const pinnedContext: ManagedToolCallPinnedContext = {
                catalogDigest: used.catalog.digest,
                effectiveGrantsHash: used.effectiveGrantsHash,
                workingDirectory: workspace?.workingDirectory ?? null,
                workspaceRevision: workspace?.revision ?? null,
                checkoutRefs,
            };
            return { executionClass, checkoutRefs, pinnedContext, pinnedContextDigest: computePinnedContextDigest(pinnedContext) };
        };
        const refuseReadOnlyCaller = (): void => {
            if (!input.readOnlyCaller) return;
            throw new ToolsSandboxError({
                code: "FORBIDDEN",
                retryable: false,
                message: `The tool "${input.name}" can change files in this sandbox, and this task is read-only. The call did not run. Report it to the parent, which can call the tool itself.`,
            });
        };
        if (input.executionClass === "write") refuseReadOnlyCaller();
        let { executionClass, checkoutRefs, pinnedContext, pinnedContextDigest } = contextFor(input.executionClass);

        // TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla Order, Send
        // If a concurrent compute stop (running -> stopping -> stopped, or sibling remint a1 -> a2)
        // commits between `_acquireChannel` and `recordPendingAndReserve` while active_call_count === 0,
        // drain the stale handle and re-acquire within `_acquireStoppingMaxWaitMs` (portal keeps 0 -> immediate 503).
        const preRecordDeadline = Date.now() + this._acquireStoppingMaxWaitMs;
        let row!: ToolsSandboxAuthorityBindingRow;
        let cached!: CachedChannelHandle;
        let recorded!: RecordPendingManagedToolCallResult;
        for (let preRecordTry = 0; preRecordTry < 5; preRecordTry += 1) {
            ({ row, cached } = await this._acquireChannel({
                sessionId: input.sessionId,
                role: input.role,
                catalog: input.catalog,
                ...(input.definitions ? { definitions: input.definitions } : {}),
                workspace: input.workspace,
                forceReacquire: preRecordTry > 0,
                ...(input.ownLeaseEpoch !== undefined ? { ownLeaseEpoch: input.ownLeaseEpoch } : {}),
                ...(input.heldLeaseEpoch !== undefined ? { heldLeaseEpoch: input.heldLeaseEpoch } : {}),
                ...(input.workflowStep ? { workflowStep: input.workflowStep } : {}),
                signal: input.signal,
            }));

            // The turn chose the class from the image that it opened with. A sandbox that started since then can run a newer
            // image, in which a read tool changes files. The class is raised before the call is recorded, and never lowered.
            // TLA+: docs/formal/tools-sandbox/ToolsSandboxDefinitionDrift.tla Reclassify
            const other = await otherDefinitions(input.definitions, cached);
            const raised = input.name !== WORKFLOW_SCRIPT_CALL_NAME && other?.classOf(input.name) === "write" && executionClass === "read";
            if (raised) {
                refuseReadOnlyCaller();
            }
            const mounted = cached.podWorkspace ?? input.workspace;
            if (raised || (other ?? opened) !== used || mounted?.revision !== workspace?.revision) {
                used = other ?? opened;
                workspace = mounted;
                ({ executionClass, checkoutRefs, pinnedContext, pinnedContextDigest } = contextFor(raised ? "write" : executionClass));
            }

            try {
                recorded = await this._journal.recordPendingAndReserve({
                    sandboxId: cached.binding.sandboxId,
                    lifetimeId: row.lifetimeId,
                    role: input.role,
                    callId: input.callId,
                    sessionId: row.sessionId,
                    turnId: input.turnId,
                    sourceCallId: encodedSourceCallId,
                    toolName: input.name,
                    executionClass,
                    inputHash,
                    argumentsCanonical,
                    pinnedContext,
                    pinnedContextDigest,
                    allocationId: cached.binding.allocationId,
                    startId: cached.handle.startId,
                    leaseEpoch: cached.member.leaseEpoch,
                    checkoutRefs,
                    holderId: this._ownerId,
                    ...(input.turnAttempt !== undefined ? { turnAttempt: input.turnAttempt } : {}),
                    ...(input.workflowStep ? { workflowStep: input.workflowStep } : {}),
                });
                break;
            } catch (recErr) {
                const canRetryStopRace = this._acquireStoppingMaxWaitMs > 0
                    && !input.signal?.aborted
                    && preRecordTry < 4
                    && Date.now() < preRecordDeadline;
                if (canRetryStopRace && (isStoppingSandboxBusyError(recErr) || isStoppedSandboxBusyError(recErr))) {
                    this.drainChannel(row.sessionId, row.lifetimeId, input.role);
                    continue;
                }
                if (canRetryStopRace && isToolsSandboxProviderError(recErr) && recErr.code === "STALE_EPOCH" && row.sandboxId) {
                    const sbCheck = await this._authority.getToolsSandbox(row.sandboxId).catch(() => null);
                    // Only retry pre-record STALE_EPOCH when the allocation itself stopped/reminted
                    // (never when another worker took over the same live allocation!).
                    if (sbCheck && (
                        sbCheck.computeState === "stopping"
                        || sbCheck.computeState === "stopped"
                        || sbCheck.allocationId !== cached.binding.allocationId
                    )) {
                        this.drainChannel(row.sessionId, row.lifetimeId, input.role);
                        continue;
                    }
                }
                throw recErr;
            }
        }

        if (recorded.kind === "existing") {
            const rec = recorded.record;
            const deadline = Date.now() + this._lookupPollMaxMs;
            const row = await this._follow(rec, { catalog: input.catalog, workspace: input.workspace, signal: input.signal, at: { cached },
                toldByCaller: input.role === "agent" && rec.turnId !== null,
                open: async () => (await this._acquireChannel({ sessionId: input.sessionId, role: input.role, catalog: input.catalog, workspace: input.workspace, intent: "reconcile",
                    forceReacquire: true, requireExactHolderEpoch: cached.member.leaseEpoch, signal: input.signal })).cached,
                over: () => input.signal?.aborted === true || Date.now() >= deadline });
            if (row.status !== "pending") return this._answerOf(row);
            throw new ToolsSandboxError({ code: "PROVIDER_UNAVAILABLE", retryable: false, message: `Call "${input.callId}" still runs in the sandbox.` });
        }

        const ref = callRefForRecord(recorded.record);
        const managedCall: ToolsSandboxManagedCall = {
            callId: ref.callId,
            name: input.name,
            arguments: toolArguments,
            ref,
            executionClass,
            ...(input.resultForm ? { resultForm: input.resultForm } : {}),
        };

        const result = await this._executeAttempt({
            record: recorded.record,
            cached,
            managedCall,
            checkoutRefs,
            catalog: used.catalog,
            workspace: input.workspace,
            signal: input.signal,
            ...(input.onSend ? { onSend: input.onSend } : {}),
        });

        // After any job-stopping tool completes, run a bounded lookup poll
        // until the stopped job confirms exit (up to _stopPollMaxMs, default 3 s).
        // When the stop call identifies a specific job/shellId, poll ONLY the matching running
        // call(s) so an unrelated background job never delays the stop poll for the full bound.
        // Never allow a lookup error here to turn an already-completed stop_bash into an error!
        if (JOB_STOPPING_TOOL_NAMES.has(input.name)) {
            let targetCallIds: ReadonlySet<string> | undefined;
            const argObj = (input.arguments && typeof input.arguments === "object")
                ? (input.arguments as Record<string, unknown>)
                : null;
            const stoppedShellId = typeof argObj?.shellId === "string" && argObj.shellId.trim().length > 0
                ? argObj.shellId.trim()
                : null;
            const stoppedCallId = typeof argObj?.callId === "string" && argObj.callId.trim().length > 0
                ? argObj.callId.trim()
                : null;
            if ((stoppedShellId || stoppedCallId) && this._journal.listRunningJobCalls && row.sandboxId) {
                try {
                    const runningNow = await this._journal.listRunningJobCalls({
                        sandboxId: row.sandboxId,
                        lifetimeId: row.lifetimeId,
                        role: input.role,
                    });
                    const matched = runningNow.filter((rec) => (stoppedCallId !== null && rec.callId === stoppedCallId)
                        || (stoppedShellId !== null && shellIdOf(rec) === stoppedShellId));
                    if (matched.length > 0) {
                        targetCallIds = new Set(matched.map((r) => r.callId));
                    }
                } catch {
                    // Fall back to polling all running jobs of the member.
                }
            }
            const stopDeadline = Date.now() + this._stopPollMaxMs;
            while (true) {
                let pollRes: { readonly releasedCallIds: readonly string[]; readonly stillRunningCallIds: readonly string[] };
                try {
                    pollRes = await this.reconcileRunningJobs({
                        sessionId: input.sessionId,
                        role: input.role,
                        catalog: input.catalog,
                        workspace: input.workspace,
                        targetCallIds,
                        requireExactHolderEpoch: cached.member.leaseEpoch,
                        signal: input.signal,
                    });
                } catch {
                    // Keep completed stop_bash successful; next turn start will reconcile.
                    break;
                }
                if (pollRes.stillRunningCallIds.length === 0) break;
                if (Date.now() >= stopDeadline || input.signal?.aborted) break;
                await new Promise((r) => setTimeout(r, Math.min(this._lookupPollIntervalMs, 200)));
            }
        }

        // Tells each run of the model once that its sandbox was restarted, with the first answer that it reads: not with a copy of skill
        // files, and not after the end of the turn. The note stays in the store until the conversation is saved (restartNoteSaved).
        const isRead = !input.sourceCallId.includes(SKILL_FILES_CALL) && !input.signal?.aborted;
        const { allocationId } = cached.binding;
        if (input.role === "agent" && isRead && (initialRow.stoppedNoticePending || row.stoppedNoticePending)
            && this._restartTold.get(row.sessionId)?.allocationId !== allocationId) {
            this._restartTold.set(row.sessionId, { lifetimeId: row.lifetimeId, allocationId });
            return {
                ...result,
                sandboxNote: "Sandbox compute restarted after being stopped. Its processes ended. Mounted workspace folders are preserved. " + OTHER_FILES_AFTER_RESTART
                    + newRevisionNote(cached.newRevision),
            };
        }

        return result;
    }

    /** A run of the model starts. What an earlier run read is not in its conversation, unless it was saved. */
    forgetRestartNote(sessionId: string): void {
        this._restartTold.delete(sessionId);
    }

    /** The conversation of the last run is saved, and with it the note that the run got. A Worker that dies before this tells it twice. */
    async restartNoteSaved(sessionId: string): Promise<void> {
        const told = this._restartTold.get(sessionId);
        if (!told) return;
        this._restartTold.delete(sessionId);
        await this._authority.consumeToolsSandboxStoppedNotice?.(sessionId, told.lifetimeId, told.allocationId);
    }

    /** Number of fire-and-forget durable cancel-mark writes currently unsettled. */
    get pendingCancelMarkCount(): number {
        return this._pendingCancelMarks.size;
    }

    /**
     * Wait (bounded) for pending fire-and-forget durable cancel-mark writes to
     * settle before the catalog pool closes. Returns true if the bound elapsed
     * with writes still unsettled.
     */
    async awaitPendingCancelMarks(timeoutMs = 5_000): Promise<boolean> {
        if (this._pendingCancelMarks.size === 0) return false;
        const limitMs = Math.max(0, Math.trunc(timeoutMs));
        if (limitMs === 0) return this._pendingCancelMarks.size > 0;
        const deadline = Date.now() + limitMs;
        while (this._pendingCancelMarks.size > 0) {
            const remainingMs = deadline - Date.now();
            if (remainingMs <= 0) return true;
            const pending = [...this._pendingCancelMarks];
            let timer: ReturnType<typeof setTimeout> | undefined;
            const timedOut = await Promise.race([
                Promise.allSettled(pending).then(() => false),
                new Promise<boolean>((resolve) => {
                    timer = setTimeout(() => resolve(true), remainingMs);
                    timer.unref?.();
                }),
            ]);
            if (timer) clearTimeout(timer);
            if (timedOut) return this._pendingCancelMarks.size > 0;
        }
        return false;
    }

    private async _executeAttempt(opts: {
        record: ManagedToolCallRecord;
        cached: CachedChannelHandle;
        managedCall: ToolsSandboxManagedCall;
        checkoutRefs: readonly string[];
        catalog: ToolsSandboxCatalog;
        workspace?: ToolsSandboxWorkspace | null;
        signal?: AbortSignal;
        onSend?: (channel: ToolsSandboxScriptChannel) => void;
    }): Promise<ToolsSandboxManagedResult> {
        const { record, cached, managedCall, checkoutRefs, catalog, workspace, signal } = opts;
        const ref = managedCall.ref;
        const callSignal = signal ?? new AbortController().signal;

        // The run was over before the call was sent, for whatever reason. So nobody sends it any more, and its row says that.
        // TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla ClosesUnsent
        if (signal?.aborted) {
            await this._writeAnswer(record, { end: "neverStarted", tree: "exited", restarted: false });
            return this._answerOf(await this._journal.getCall(record) ?? record, signal.reason);
        }
        const inTurn = record.role === "agent" && record.turnId !== null;
        let cancelMark: Promise<void> | undefined;
        const marked = async (): Promise<void> => await cancelMark;
        const onAbort = () => {
            // Without an order only the wait ends: the command goes on, and the next attempt of the turn takes its result. A call
            // without a turn has nobody who comes back for it, so every abort of it is an order.
            if (inTurn && !ordersEnd(signal)) return;
            // Persist cancellation intent durably so a worker move never retries a cancelled call.
            // TLA+: docs/formal/tools-sandbox/ToolsSandboxCancelDrain.tla TrackCancelMark
            if (this._journal.markCancelRequested) {
                const tracked = this._markCancel(record)
                    .finally(() => {
                        this._pendingCancelMarks.delete(tracked);
                    });
                this._pendingCancelMarks.add(tracked);
                cancelMark = tracked;
            }
            // TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla Stop
            void cached.handle.sandbox.cancel(ref, new AbortController().signal).catch(() => {});
        };
        signal?.addEventListener("abort", onAbort, { once: true });

        // TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla TimeLimit, Close
        // ONE RULE enforced by an unconditional outer `finally` around the ENTIRE invoke path:
        // when `_executeAttempt` exits (with a result or ANY error), the journal row is terminal
        // (`completed`, `failed`, `cancelled`).
        // `pending` stays only what somebody asks about later: after `STALE_EPOCH`, and when a run ended without an order.
        const turnIsOver = (): boolean => inTurn && signal?.aborted === true;
        let settledOrStaleEpoch = false;
        let lastErrorMessage: string | null = null;

        try {
            let result: ToolsSandboxManagedResult;
            try {
                // TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla Send
                assertCallRefMatchesHandle(ref, cached.binding, cached.member, cached.handle, { mode: "invoke" });
                opts.onSend?.({
                    leaseEpoch: cached.member.leaseEpoch,
                    exchange: async (message, exchangeSignal) => {
                        const { sandbox } = cached.handle;
                        if (!sandbox.exchangeScript) {
                            throw new ToolsSandboxError({ code: "FORBIDDEN", retryable: false, message: "This sandbox cannot run scripts." });
                        }
                        return await sandbox.exchangeScript({ ...message, ref }, exchangeSignal);
                    },
                });
                result = await cached.handle.sandbox.invoke(managedCall, callSignal);
            } catch (err) {
                lastErrorMessage = err instanceof Error ? err.message : String(err);

                // STALE_EPOCH: another worker took over this session channel.
                // Drain local handle and leave row pending + lease held for the new owner to reconcile.
                if (isToolsSandboxProviderError(err) && err.code === "STALE_EPOCH") {
                    this.drainChannel(record.sessionId, record.lifetimeId, record.role);
                    settledOrStaleEpoch = true;
                    throw err;
                }

                // Before ANY error settlement (ALLOCATION_LOST, pre-start refusal, read failure,
                // or post-dispatch re-check), confirm THIS worker still owns the channel (epoch >= dispatch
                // epoch). If another worker already took over, drain & yield with STALE_EPOCH leaving the
                // pending row untouched for the active worker to reconcile!
                try {
                    await this._verifyCurrentChannelAuthority(
                        record.sessionId,
                        record.lifetimeId,
                        record.role,
                        ref.member.leaseEpoch,
                        true,
                    );
                } catch (authErr) {
                    if (isToolsSandboxProviderError(authErr) && authErr.code === "STALE_EPOCH") {
                        this.drainChannel(record.sessionId, record.lifetimeId, record.role);
                        settledOrStaleEpoch = true;
                        throw authErr;
                    }
                }

                // A lost pod, a refusal before the start and a read need no more questions to the sandbox, also while the Worker
                // shuts down. A write on a lost pod waits for the release of its pod (_follow).
                if (isToolsSandboxProviderError(err) && err.code === "ALLOCATION_LOST") {
                    await this._reportAllocationLost(cached.binding.sandboxId, cached.binding.allocationId);
                    settledOrStaleEpoch = true;
                    if (turnIsOver()) return await this._endOfEndedTurn(record, signal, err, NO_RESULT);
                    return await this._askUntilAnswered(record, { catalog, workspace, signal, marked, originalError: err, heard: NO_RESULT });
                }
                if (turnIsOver()) {
                    this.drainChannel(record.sessionId, record.lifetimeId, record.role);
                    settledOrStaleEpoch = true;
                    return await this._endOfEndedTurn(record, signal, err);
                }

                // Contract rule: START_CHANGED from invoke means REFUSED BEFORE ENTRY
                // (the call did not start; a provider whose executor restarts during an in-flight
                // call MUST answer PROVIDER_UNAVAILABLE / disconnect, never START_CHANGED).
                // Combined with PRE_START_REFUSAL_CODES and ToolsSandboxError INVALID_INPUT ->
                // nothing ran. That is an answer like any other.
                if (
                    (isToolsSandboxProviderError(err) && (err.code === "START_CHANGED" || PRE_START_REFUSAL_CODES.has(err.code)))
                    || (isToolsSandboxError(err) && err.code === "INVALID_INPUT")
                ) {
                    if (err.code === "START_CHANGED") {
                        this.drainChannel(record.sessionId, record.lifetimeId, record.role);
                    }
                    settledOrStaleEpoch = true;
                    return await this._askUntilAnswered(record, { catalog, workspace, signal, marked, originalError: err,
                        heard: { end: "neverStarted", tree: "exited", restarted: false, reason: `${err.code}: ${err.message}` } });
                }

                // A script changes no files itself, so its call is a read. But it can still run after this error: its row stays
                // open until its end is proven (endCalls).
                // TLA+: docs/formal/tools-sandbox/ToolsSandboxScript.tla Break
                if (record.toolName === WORKFLOW_SCRIPT_CALL_NAME) {
                    this.drainChannel(record.sessionId, record.lifetimeId, record.role);
                    settledOrStaleEpoch = true;
                    throw err;
                }

                // Reads: a read that fails before OR after dispatch is settled as failed/exited AT ONCE
                // (a read changes nothing and holds no writer lease).
                if (record.executionClass === "read") {
                    this.drainChannel(record.sessionId, record.lifetimeId, record.role);
                    settledOrStaleEpoch = true;
                    if (!await this._failRead(record, lastErrorMessage, inTurn)) return await this._endOfEndedTurn(record, signal, err);
                    throw err;
                }

                // A write whose answer did not arrive. Its row stays pending until the sandbox says how it ended, or is proven gone.
                settledOrStaleEpoch = true;
                return await this._askUntilAnswered(record, { catalog, workspace, signal, marked, originalError: err });
            }

            try {
                assertCallRefMatchesHandle(result.ref, cached.binding, cached.member, cached.handle, { mode: "invoke" });
                assertManagedResultMatchesRef(result, ref);
                // Accept this worker's own newer epoch (`allowNewerSameOwnerEpoch = true`)
                // so a known result still settles cleanly if this worker bumped its own epoch mid-call.
                await this._verifyCurrentChannelAuthority(
                    record.sessionId,
                    record.lifetimeId,
                    record.role,
                    ref.member.leaseEpoch,
                    true,
                );

                // Normalize any non-exited provider result jobTreeState to 'running' so the journal
                // and model never hide a live job behind an unvalidated state string.
                const normalizedJobTreeState: "exited" | "running" = result.jobTreeState === "exited" ? "exited" : "running";
                const normalizedResult: ToolsSandboxManagedResult = result.jobTreeState === normalizedJobTreeState
                    ? result
                    : { ...result, jobTreeState: normalizedJobTreeState };

                // TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla Close
                const closed = await this._journal.completeCall({
                    sandboxId: record.sandboxId,
                    lifetimeId: record.lifetimeId,
                    role: record.role,
                    callId: record.callId,
                    status: "completed",
                    jobTreeState: normalizedJobTreeState,
                    outcome: normalizedResult,
                    exitCode: normalizedResult.exitCode ?? null,
                    outputHandle: normalizedResult.outputHandle ?? null,
                    executionClass: record.executionClass,
                    // After the end of its turn nobody takes what the call returns for sure, so the store tells the portal.
                    toldByCaller: inTurn && !turnIsOver(),
                });

                await this._settleMemberLeases(record, checkoutRefs);
                settledOrStaleEpoch = true;
                // Whoever closed the row before told the portal its end, and the agent gets the same one.
                return closed ? normalizedResult : await this._endOfEndedTurn(record, signal, new Error(CALL_MAY_STILL_RUN),
                    { end: "result", tree: normalizedJobTreeState, restarted: false, outcome: normalizedResult });
            } catch (err) {
                // The result came, but it could not be checked or written down. That is no answer, so the call asks again.
                if (turnIsOver()) return await this._endOfEndedTurn(record, signal, err);
                if (record.executionClass === "read" || (isToolsSandboxError(err) && err.code === "SANDBOX_DETACHED")) throw err;
                return await this._askUntilAnswered(record, { catalog, workspace, signal, marked, originalError: err });
            }
        } finally {
            signal?.removeEventListener("abort", onAbort);
            // The next look at this call reads its row, so the mark must be there.
            await cancelMark;

            // A read that failed in an unexpected way. For a write nobody guesses: its row stays pending, and somebody asks.
            if (!settledOrStaleEpoch && record.executionClass === "read") {
                try {
                    // Another worker that took the channel looks at the row itself.
                    await this._verifyCurrentChannelAuthority(record.sessionId, record.lifetimeId, record.role, ref.member.leaseEpoch, true);
                    await this._failRead(record, lastErrorMessage ?? "Read tool call failed before settlement.", inTurn);
                } catch {
                    // Never hides the first error.
                }
            }
        }
    }

    /** A read has no effect, so the turn goes on without its answer. */
    private async _failRead(call: ManagedToolCallRecord, error: string, toldByCaller = false): Promise<ManagedToolCallRecord | null> {
        const { sandboxId, lifetimeId, role, callId } = call;
        return await this._journal.completeCall({ sandboxId, lifetimeId, role, callId, executionClass: "read", status: "failed", jobTreeState: "exited", outcome: { error }, toldByCaller })
            .catch(() => null);
    }

    /** What a closed row says, word for word: the result of the call, or the error that the portal reads too. */
    private _answerOf(row: ManagedToolCallRecord, cause?: unknown): ToolsSandboxManagedResult {
        const { outcome, error, didNotStart, wasCut } = entryOf(row);
        if (outcome) return outcome;
        const known = isToolsSandboxProviderError(cause) || isToolsSandboxError(cause) ? cause : undefined;
        const code = known?.code === "ALLOCATION_LOST" ? known.code : wasCut ? "CALL_OUTCOME_UNKNOWN" : known?.code ?? (row.contentRemoved && !didNotStart ? "OUTPUT_EXPIRED" : "PROVIDER_UNAVAILABLE");
        throw new ToolsSandboxError({ code, retryable: didNotStart === true && (known === undefined || known.retryable || known.code === "START_CHANGED"), message: error ?? "",
            ...(didNotStart && cause !== undefined ? { details: { ...(known ? { providerCode: known.code } : {}), providerMessage: cause instanceof Error ? cause.message : String(cause) } } : {}) });
    }

    /**
     * Asks about an open call until its row is closed, and returns the row. It writes down what the sandbox says, and no answer
     * writes nothing. It never sends the call again.
     *
     * Each round begins with the row, because somebody else can have closed it, and that is the answer. So no exit comes without a
     * look at the row. `over` says that nobody waits any more: then it returns the row as it is. `heard`: an answer that came already.
     * STALE_EPOCH: another worker has the channel, and the call. `at.lost`: the error that said that the pod is lost.
     * `at.answer`: the last end that it heard. `at.lostSince`: when the pod was lost, so that several open calls wait for it only once.
     *
     * When the pod is lost (`NO_RESULT`), it asks nothing more. A write that would look again waits for the confirmed release, which closes
     * the row as cut, as long as the next command would wait for it. After that, and at the last look, it closes the row itself, and nobody
     * knows if the command still runs.
     */
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla Answer, Close
    private async _follow(call: ManagedToolCallRecord, { over, at, open, toldByCaller, heard, ...target }: AskTarget & {
        readonly over: (round: number, row: ManagedToolCallRecord) => boolean;
        readonly at: { cached?: CachedChannelHandle; lost?: unknown; answer?: ToolsSandboxAnswer; lostSince?: number };
        readonly open: () => Promise<CachedChannelHandle>;
        readonly toldByCaller?: boolean;
        readonly heard?: ToolsSandboxAnswer;
    }): Promise<ManagedToolCallRecord> {
        const began = Date.now();
        let stale: unknown;
        let refused: ToolsSandboxAnswer | undefined;
        const waitsForRelease = (round: number, row: ManagedToolCallRecord): boolean => at.lostSince !== undefined && row.executionClass === "write"
            && !over(round + 1, row) && Date.now() - at.lostSince < this._acquireStoppingMaxWaitMs;
        for (let round = 0; ; round += 1) {
            const row = await this._journal.getCall(call).catch(() => null) ?? call;
            // Somebody ordered the end, or closed the row, while this heard the answer.
            if (refused && (row.status !== "pending" || row.cancelRequested) && await this._writeAnswer(row, refused).catch(() => false)) continue;
            if (row.status !== "pending") return row;
            if (stale) throw stale;
            if (over(round, row)) return row;
            // After an order nobody else may be there to close the row.
            const told = toldByCaller && !row.cancelRequested;
            try {
                let answer = at.lostSince === undefined ? heard : NO_RESULT;
                if (!answer) {
                    const channel = { cached: at.cached ??= await open() };
                    const asked = await this._ask(row, channel, { ...target, giveUp: () => over(round, row), cancelled: round > 0 });
                    at.cached = "answer" in asked ? channel.cached : undefined;
                    if ("stale" in asked) throw asked.stale;
                    if ("gone" in asked) {
                        at.lost = asked.gone;
                        await this._reportAllocationLostSafe(row.sandboxId, callRefForRecord(row).allocationId);
                    }
                    answer = "answer" in asked ? asked.answer : "gone" in asked ? NO_RESULT : undefined;
                    if (answer?.end === "result") await this._verifyCurrentChannelAuthority(row.sessionId, row.lifetimeId, row.role, channel.cached.member.leaseEpoch, true);
                }
                if (answer && rowAfter(row, answer)?.close) at.answer = answer;
                if (answer === NO_RESULT) at.lostSince ??= Date.now();
                if (answer && !waitsForRelease(round, row) && !over(round, row)) {
                    if (await this._writeAnswer(row, answer, told)) continue;
                    if (rowAfter(row, answer)?.close) refused = answer;
                }
            } catch (err) {
                at.cached = undefined;
                // WORKSPACE_BUSY: another portal has the channel, and waits for its own command.
                if (isToolsSandboxProviderError(err) && err.code === "STALE_EPOCH" || isToolsSandboxError(err) && err.code === "WORKSPACE_BUSY") {
                    stale = err;
                    continue;
                }
                // The pod of an open call stops. Its result does not come any more, so this waits as for a lost pod.
                if (isStoppingSandboxBusyError(err)) at.lostSince ??= Date.now();
                if (isPodGoneError(err)) {
                    at.lost = err;
                    at.answer = NO_RESULT;
                    at.lostSince ??= Date.now();
                    if (!waitsForRelease(round, row) && !over(round, row) && await this._writeAnswer(row, NO_RESULT, told).catch(() => false)) continue;
                }
            }
            if (!over(round + 1, row)) await waitAbortable(Date.now() - began < this._lookupPollMaxMs ? this._lookupPollIntervalMs : 1_000, target.signal);
        }
    }

    /**
     * The answer of the sandbox did not arrive. The turn waits for its own command, so this asks on until there is an answer or the
     * turn ends (_endOfEndedTurn).
     */
    private async _askUntilAnswered(
        call: ManagedToolCallRecord,
        { catalog, workspace, signal, marked, originalError, heard }: {
            catalog: ToolsSandboxCatalog; workspace?: ToolsSandboxWorkspace | null; signal?: AbortSignal; originalError: unknown; heard?: ToolsSandboxAnswer;
            /** Resolves when the cancel mark of an aborted call is written: the row must close as cancelled. */
            marked?: () => Promise<void>;
        },
    ): Promise<ToolsSandboxManagedResult> {
        const { sessionId, lifetimeId, role } = call;
        const { leaseEpoch } = callRefForRecord(call).member;
        const at: { cached?: CachedChannelHandle; lost?: unknown; answer?: ToolsSandboxAnswer } = {};
        const inTurn = role === "agent" && call.turnId !== null;
        const follow = (asks: AbortSignal, over: (round: number, row: ManagedToolCallRecord) => boolean) => this._follow(call, { catalog, workspace, signal: asks, over, at, toldByCaller: inTurn, ...(heard ? { heard } : {}),
            open: async () => {
                this.drainChannel(sessionId, lifetimeId, role);
                return (await this._acquireChannel({ sessionId, role, catalog, workspace, intent: "reconcile", forceReacquire: true, requireExactHolderEpoch: leaseEpoch, signal: asks })).cached;
            } });
        // Once somebody ordered its end, he closes the row.
        let row = signal ? await follow(signal, (_round, { cancelRequested }) => signal.aborted || (inTurn && cancelRequested === true)) : call;
        if (row.status === "pending") await marked?.();
        // The portal has no turn, so it asks once more itself after its time limit. Whoever ends a turn asks then.
        if (row.status === "pending" && (role === "control" || !signal)) {
            at.cached = undefined;
            row = await follow(AbortSignal.timeout(10_000), (round) => round > 0);
        }
        const cause = at.lost ?? originalError;
        // Somebody closed the row during the last question, and did not know the end.
        if (row.status !== "pending" && row.jobTreeState !== "exited" && (at.answer?.tree === "exited" || at.answer?.end === "result")) {
            await this._writeAnswer(row, at.answer).catch(() => false);
            row = await this._journal.getCall(row).catch(() => null) ?? row;
        }
        return row.status === "pending" ? await this._endOfEndedTurn(row, signal, cause, at.answer) : this._answerOf(row, cause);
    }

    /**
     * The end of a call after the end of its turn. The one who ends the turn asks for it, and the call takes what he writes down. When
     * his few seconds are over, or with an `answer` of its own, the call closes its row itself: after the report of a Workflow step the
     * turn goes on, and the agent and the portal must not get two different ends. Without an order the row stays open for the next attempt.
     */
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla AnswersWithoutEnd
    private async _endOfEndedTurn(call: ManagedToolCallRecord, signal: AbortSignal | undefined, error: unknown, answer?: ToolsSandboxAnswer): Promise<ToolsSandboxManagedResult> {
        const until = Date.now() + (answer ? 0 : this._stopPollMaxMs);
        for (let closes = false; ;) {
            let row = await this._journal.getCall(call).catch(() => null);
            if (row && row.status !== "pending") {
                // Whoever closed it did not know how it ends. This frees its folder, and a result replaces his words.
                if (answer) {
                    await this._writeAnswer(row, answer).catch(() => false);
                    row = await this._journal.getCall(row).catch(() => null) ?? row;
                }
                return this._answerOf(row, error);
            }
            if (closes || call.role !== "agent" || call.turnId === null || (signal?.aborted && !ordersEnd(signal))) throw error;
            closes = Date.now() >= until;
            if (closes) await this._writeAnswer(row ?? call, answer ?? NO_RESULT).catch(() => false);
            else await waitAbortable(100, undefined);
        }
    }

    private async _listLiveMemberWriteCalls(
        sandboxId: string,
        lifetimeId: string,
        role: ToolsSandboxMemberRole,
    ): Promise<readonly ManagedToolCallRecord[]> {
        const outstanding = await this._journal.listOutstandingCalls({ sandboxId, lifetimeId, role });
        const running = this._journal.listRunningJobCalls
            ? await this._journal.listRunningJobCalls({ sandboxId, lifetimeId, role })
            : [];
        const byId = new Map<string, ManagedToolCallRecord>();
        for (const c of [...outstanding, ...running]) {
            if (isLiveMemberWriteCall(c)) byId.set(c.callId, c);
        }
        return [...byId.values()];
    }

    /**
     * The locks of a member after a change of one of its calls, for a store in memory. PostgreSQL settles them in the transaction
     * of the change (`atomicLeaseSettlement`). No `checkoutRefs`: all locks of the member.
     */
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla Holds
    private async _settleMemberLeases(record: ManagedToolCallRecord, checkoutRefs: readonly string[]): Promise<void> {
        if (record.executionClass !== "write" || this._journal.atomicLeaseSettlement === true) return;
        const refs = checkoutRefs.length > 0 ? checkoutRefs : null;
        if (this._writerLeases.settleMemberLeases) {
            const liveWriteCalls = await this._listLiveMemberWriteCalls(record.sandboxId, record.lifetimeId, record.role);
            await this._writerLeases.settleMemberLeases({
                checkoutRefs: refs,
                sandboxId: record.sandboxId,
                sessionId: record.sessionId,
                lifetimeId: record.lifetimeId,
                role: record.role,
                liveWriteCalls,
            });
            return;
        }
        // Fallback for custom test stores without settleMemberLeases.
        if (refs && refs.length > 0) {
            const ref = callRefForRecord(record);
            await this._writerLeases.release({
                checkoutRefs: refs,
                holder: {
                    sandboxId: record.sandboxId,
                    sessionId: record.sessionId,
                    lifetimeId: record.lifetimeId,
                    role: record.role,
                    callId: record.callId,
                    allocationId: ref.allocationId,
                    startId: ref.startId,
                    leaseEpoch: ref.member.leaseEpoch,
                },
                proof: "call_exited",
            });
        }
    }

    /**
     * Poll `lookup` on completed calls whose `jobTreeState` is `"running"`,
     * cancel any whose tool/grant is no longer admitted at this turn boundary,
     * and release their `checkout_writer_leases` once exit is proven.
     */
    async reconcileRunningJobs(input: {
        readonly sessionId: string;
        readonly role: ToolsSandboxMemberRole;
        readonly catalog: ToolsSandboxCatalog;
        readonly workspace?: ToolsSandboxWorkspace | null;
        readonly admittedToolNames?: ReadonlySet<string>;
        /** When set, poll ONLY these callIds (e.g. the specific job stopped by stop_bash). */
        readonly targetCallIds?: ReadonlySet<string>;
        /** Optional exact-holder zero-takeover fence (used by post-invoke stop_bash polls). */
        readonly requireExactHolderEpoch?: number;
        readonly giveUp?: () => boolean;
        readonly signal?: AbortSignal;
    }): Promise<{
        readonly releasedCallIds: readonly string[];
        readonly stillRunningCallIds: readonly string[];
        readonly staleEpoch?: boolean;
    }> {
        if (!this._journal.listRunningJobCalls) {
            return { releasedCallIds: [], stillRunningCallIds: [] };
        }
        const row = await this._authority.requireSessionSandboxBinding(input.sessionId);
        if (row.kind === "null" || !row.sandboxId || row.membershipState !== "active") {
            return { releasedCallIds: [], stillRunningCallIds: [] };
        }
        const allRunning = await this._journal.listRunningJobCalls({
            sandboxId: row.sandboxId,
            lifetimeId: row.lifetimeId,
            role: input.role,
        });
        const running = input.targetCallIds && input.targetCallIds.size > 0
            ? allRunning.filter((r) => input.targetCallIds!.has(r.callId))
            : allRunning;
        if (running.length === 0) {
            return { releasedCallIds: [], stillRunningCallIds: [] };
        }

        // Only a pod that runs is asked. While it stops, and after that, only its confirmed release proves an end, and writes it.
        const sbRow = await this._authority.getToolsSandbox(row.sandboxId);
        const releasedCallIds: string[] = [];
        const stillRunningCallIds: string[] = [];
        const liveRunning: ManagedToolCallRecord[] = [];
        for (const rec of running) {
            if (sbRow?.computeState === "running" && rec.originalAllocationId === sbRow.allocationId) liveRunning.push(rec);
            else stillRunningCallIds.push(rec.callId);
        }
        if (liveRunning.length === 0) {
            return { releasedCallIds, stillRunningCallIds };
        }

        const exactHolderOpt = input.requireExactHolderEpoch !== undefined
            ? { requireExactHolderEpoch: input.requireExactHolderEpoch }
            : {};

        let cached: CachedChannelHandle;
        try {
            ({ cached } = await this._acquireChannel({
                sessionId: input.sessionId,
                role: input.role,
                catalog: input.catalog,
                workspace: input.workspace,
                intent: "reconcile",
                ...exactHolderOpt,
                signal: input.signal,
            }));
        } catch (err) {
            // Without a channel nothing changes, and the turn goes on. STALE_EPOCH: another worker has the channel, so this one runs no tool.
            if (isToolsSandboxProviderError(err) && err.code === "STALE_EPOCH") {
                return {
                    releasedCallIds,
                    stillRunningCallIds: [...stillRunningCallIds, ...liveRunning.map((r) => r.callId)],
                    staleEpoch: true,
                };
            }
            return {
                releasedCallIds,
                stillRunningCallIds: [...stillRunningCallIds, ...liveRunning.map((r) => r.callId)],
            };
        }
        const at = { cached };
        const target = { catalog: input.catalog, workspace: input.workspace, signal: input.signal, giveUp: input.giveUp };
        let staleEpoch = false;

        // TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla Answer
        for (const rec of liveRunning) {
            const revoked = input.admittedToolNames !== undefined && !input.admittedToolNames.has(rec.toolName);
            if (revoked) await this._markCancel(rec);
            const asked = await this._ask(revoked ? { ...rec, cancelRequested: true } : rec, at, target);
            if ("replaced" in asked) {
                // They are all of the same pod, also those that it answered about before.
                const ended = liveRunning.map((one) => one.callId);
                return { releasedCallIds: ended, stillRunningCallIds: stillRunningCallIds.filter((callId) => !ended.includes(callId)) };
            }
            if ("gone" in asked) await this._reportAllocationLostSafe(rec.sandboxId, callRefForRecord(rec).allocationId);
            staleEpoch = "stale" in asked;
            if ("answer" in asked) await this._writeAnswer(rec, asked.answer).catch(() => false);
            if ("answer" in asked && asked.answer.tree === "exited") releasedCallIds.push(rec.callId);
            else if (!("answer" in asked) || asked.answer.tree === "running") stillRunningCallIds.push(rec.callId);
            if ("gone" in asked || staleEpoch) break;
        }
        return { releasedCallIds, stillRunningCallIds, ...(staleEpoch ? { staleEpoch: true } : {}) };
    }

    /**
     * Before the model runs: asks about each open call, and writes down what the sandbox says. A turn that starts again waits here
     * for the writes of its own earlier attempt, as that attempt would, also while the sandbox gives no answer or stops. It asks
     * once about a write of another turn, and a few seconds about its own one whose end was ordered. Then it goes on: the agent
     * reads that it may still run.
     */
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla Waits, StartModel
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCatalogDiscovery.tla ReconcileLookupOrCancelWithoutDiscovery
    async reconcileOutstandingCalls(
        input: ReconcileOutstandingCallsInput,
    ): Promise<ReconcileOutstandingCallsResult> {
        const { sessionId, role, catalog, workspace, signal, giveUp } = input;
        const binding = await this._authority.requireSessionSandboxBinding(sessionId);
        if (binding.kind === "null" || !binding.sandboxId) return { blocked: false, resolved: [], runningCalls: [] };
        if (binding.membershipState !== "active") {
            throw new ToolsSandboxError({
                code: "SANDBOX_DETACHED",
                retryable: false,
                message: `Session "${sessionId}" membership is ${binding.membershipState}.`,
            });
        }
        const resolved: ReconciledCallEntry[] = [];
        const stale = { blocked: true, code: "STALE_EPOCH", resolved, runningCalls: [] } as const;
        // The closed calls first: this frees the locks of those that ended, and ends those whose tool the session lost.
        if ((await this.reconcileRunningJobs({ sessionId, role, catalog, workspace, admittedToolNames: input.admittedToolNames, signal, ...(giveUp ? { giveUp } : {}) })).staleEpoch) return stale;

        // One for all calls, also for the time of a lost pod: they are all of the same pod. The write that lets the next pod start closes every
        // open call of the last one first (_endCallsOfReleased, in the transaction of completeToolsSandboxCleanupItem).
        const at: { cached?: CachedChannelHandle } = {};
        const open = async () => (await this._acquireChannel({ sessionId, role, catalog, workspace, intent: "reconcile", forceReacquire: true, signal })).cached;
        for (const call of await this._journal.listOutstandingCalls({ sandboxId: binding.sandboxId, lifetimeId: binding.lifetimeId, role })) {
            const own = role === "control" || (input.turnId !== undefined && call.turnId === input.turnId);
            const isWrite = call.executionClass === "write";
            const deadline = Date.now() + this._lookupPollMaxMs;
            /** `once`: nobody waits for it, or its end was ordered. `turn`: the turn waits for its own write. `short`: a read, or the portal. */
            const waits = ({ cancelRequested }: ManagedToolCallRecord) => (!own || cancelRequested ? "once" : isWrite && giveUp ? "turn" : "short");
            const over = (round: number, row: ManagedToolCallRecord): boolean => signal?.aborted === true || giveUp?.() === true
                || (round > 0 && (waits(row) === "once" || (waits(row) === "short" && Date.now() >= deadline)));
            let row: ManagedToolCallRecord;
            try {
                row = await this._follow(call, { catalog, workspace, signal, over, at, open });
            } catch (err) {
                if (isToolsSandboxProviderError(err) && err.code === "STALE_EPOCH") return stale;
                throw err;
            }
            // Nobody waits for a read. A script is not one: something of it can still write.
            if (row.status === "pending" && !isWrite && call.turnId !== null && giveUp?.() !== true) {
                await this._failRead(row, CALL_GAVE_NO_RESULT);
                row = await this._journal.getCall(row).catch(() => null) ?? row;
            }
            if (row.status !== "pending") resolved.push(entryOf(row));
        }
        const holding = await this._listLiveMemberWriteCalls(binding.sandboxId, binding.lifetimeId, role);
        return { blocked: false, resolved, runningCalls: holding.filter((call) => call.status !== "completed") };
    }

    /** One question to the sandbox, or its channel. No answer in time is no answer, so nobody hangs on it. */
    private _inTime<T>(ask: (signal: AbortSignal) => Promise<T>, signal: AbortSignal, what: string): Promise<T> {
        const failed = (message: string) => () => new ToolsSandboxProviderError({ code: "PROVIDER_UNAVAILABLE", retryable: true, message });
        return raceWithTimeoutAndSignal(ask, {
            signal,
            timeoutMs: this._lookTimeoutMs,
            makeTimeoutError: failed(`${what} did not answer in ${this._lookTimeoutMs / 1000} s.`),
            makeAbortError: failed(`${what} was aborted.`),
        });
    }

    private _look(cached: CachedChannelHandle, ref: ToolsSandboxCallRef, signal: AbortSignal): Promise<ToolsSandboxLookup> {
        return this._inTime((lookSignal) => cached.handle.sandbox.lookup(ref, lookSignal), signal, `The look at call "${ref.callId}"`);
    }

    /**
     * Asks about a call through the channel in `at`, which can be a fresh one afterwards. The epoch never changes.
     * `replaced`: the sandbox has another pod now, or none. A pod is replaced only after its confirmed release, and that wrote the end of its calls.
     */
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla SendsEnd
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxPodChange.tla AsksNewPod, Replaced
    private async _ask(
        call: ManagedToolCallRecord,
        at: { cached: CachedChannelHandle },
        target: AskTarget,
    ): Promise<AskedSandbox<{ readonly startId: string }> | { readonly replaced: true }> {
        const ref = callRefForRecord(call);
        if (at.cached.binding.allocationId !== ref.allocationId) return { replaced: true };
        const { signal = new AbortController().signal } = target;
        const asked = await askSandbox<{ readonly startId: string }>({
            callStartId: ref.startId,
            handle: at.cached.handle,
            look: async () => {
                if (target.giveUp?.()) throw new ToolsSandboxProviderError({ code: "PROVIDER_UNAVAILABLE", retryable: true, message: "The turn is over, so nothing asks about this call now." });
                const { cached } = at;
                assertCallRefMatchesHandle(ref, cached.binding, cached.member, cached.handle, { mode: "lookup" });
                return await this._look(cached, ref, signal);
            },
            takeFresh: async () => {
                await this._takeFresh(call, at, target);
                return at.cached.handle;
            },
            ...(call.cancelRequested && !target.cancelled ? { cancel: async () => {
                if (target.giveUp?.()) return;
                const { cached } = at;
                assertCallRefMatchesHandle(ref, cached.binding, cached.member, cached.handle, { mode: "cancel" });
                await raceWithTimeoutAndSignal((cancelSignal) => cached.handle.sandbox.cancel(ref, cancelSignal), { signal, timeoutMs: this._lookTimeoutMs });
            } } : {}),
        });
        if ("stale" in asked) {
            const pod = await this._podWithoutOtherWorker(call).catch(() => null);
            if (pod && pod.allocationId !== ref.allocationId) return { replaced: true };
        }
        if ("answer" in asked && asked.answer.end === "result" && call.status === "pending") {
            const { cached } = at;
            assertCallRefMatchesHandle(asked.answer.outcome.ref, cached.binding, cached.member, cached.handle, { mode: "lookup" });
            assertManagedResultMatchesRef(asked.answer.outcome, ref);
        }
        return asked;
    }

    /** The sandbox as it is now, or null if another worker has the channel. The stop of a pod takes the channel from everybody, and that is no other worker. */
    private async _podWithoutOtherWorker({ sessionId, lifetimeId, role, sandboxId }: ManagedToolCallRecord) {
        // The pod first: who takes the channel to a new pod is seen then.
        // TLA+: docs/formal/tools-sandbox/ToolsSandboxPodChange.tla LooksFirst, LooksAgain
        const sandbox = await this._authority.getToolsSandbox(sandboxId);
        const now = await this._authority.requireSessionSandboxBinding(sessionId);
        const owner = role === "agent" ? now.agentOwnerId : now.controlOwnerId;
        return now.lifetimeId === lifetimeId && now.membershipState === "active" && (!owner || owner === this._ownerId) ? sandbox : null;
    }

    private async _takeFresh(call: Pick<ManagedToolCallRecord, "sessionId" | "lifetimeId" | "role">, at: { cached: CachedChannelHandle }, target: AskTarget): Promise<void> {
        const { sessionId, lifetimeId, role } = call;
        const { catalog, workspace, ownLeaseEpoch, signal } = target;
        const requireExactHolderEpoch = at.cached.member.leaseEpoch;
        this.drainChannel(sessionId, lifetimeId, role);
        ({ cached: at.cached } = await this._acquireChannel({ sessionId, role, catalog, workspace, intent: "reconcile", forceReacquire: true, requireExactHolderEpoch,
            ...(ownLeaseEpoch !== undefined ? { ownLeaseEpoch } : {}), signal }));
    }

    /** Writes down what the sandbox said about a call (rowAfter). False: nothing changed. */
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla Close
    private async _writeAnswer(call: ManagedToolCallRecord, answer: ToolsSandboxAnswer, toldByCaller = false): Promise<boolean> {
        return await this._writeRow(call, rowAfter(call, answer), toldByCaller);
    }

    private async _writeRow(call: ManagedToolCallRecord, row: ReturnType<typeof rowAfter>, toldByCaller = false): Promise<boolean> {
        if (row === null) return false;
        const { sandboxId, lifetimeId, role, callId, executionClass } = call;
        const { tree, close } = row;
        const result = close?.status === "completed" ? close.outcome as ToolsSandboxManagedResult : null;
        const changed = close
            ? await this._journal.completeCall({ sandboxId, lifetimeId, role, callId, executionClass, status: close.status, jobTreeState: tree, outcome: close.outcome, toldByCaller,
                ...(result ? { exitCode: result.exitCode ?? null, outputHandle: result.outputHandle ?? null } : {}) })
            : await this._journal.updateJobTreeState(call, tree);
        // Somebody closed the row a moment before, and did not know that nothing of the command is left.
        if (close && !changed && !toldByCaller && tree === "exited") await this._journal.updateJobTreeState(call, tree);
        await this._settleMemberLeases(call, call.pinnedContext.checkoutRefs ?? []);
        return changed !== null;
    }

    /** The channel that the calls of the turn with this signal had, or undefined if it made none. */
    channelOfTurn(turnSignal: AbortSignal): ToolsSandboxTurnChannel | undefined {
        return this._channelsByTurn.get(turnSignal);
    }

    /** The calls of a Workflow session that `mine` names and that can still have a process in the sandbox, or an open row. */
    async liveWorkflowCalls(sessionId: string, mine: (callId: string) => boolean): Promise<readonly string[]> {
        return (await this._liveMemberCalls(sessionId)).filter((call) => mine(call.callId)).map((call) => call.callId);
    }

    private async _liveMemberCalls(sessionId: string): Promise<readonly ManagedToolCallRecord[]> {
        const row = await this._authority.requireSessionSandboxBinding(sessionId);
        if (row.kind === "null" || !row.sandboxId || row.membershipState !== "active") return [];
        const filter = { sandboxId: row.sandboxId, lifetimeId: row.lifetimeId, role: "agent" as const };
        return [...await this._journal.listOutstandingCalls(filter), ...await this._journal.listRunningJobCalls?.(filter) ?? []];
    }

    /**
     * Ends the calls of this session that `which` names: Workflow scripts first, then the other calls, each in the turn that `inTurn`
     * gives it. It never starts a call, also not one that did not start yet. `left`: the calls whose end is not proven.
     *
     * The rule for all who end calls: name them, write down that they are to end, hold the channel with a known epoch, cancel, and
     * never start anything. What is left then ends through the Cleanup pass, or with the pod.
     *
     * With `own`, it fails with STALE_EPOCH if another worker took the channel since then. Without it, it takes the channel,
     * once, which ends the scripts of the worker that had it. So only a turn before its model run, the start of a step and the
     * end of a run do that: `leaseEpoch` is what they have then, for the next try.
     *
     * With `workflowStep`, nothing is written before the channel but the end of older attempts, and only while the step waits with
     * this attempt. A newer call can be the place of a worker that starts its attempt at this moment. Who has the channel after
     * that worker lost it can end the call, because then its attempt never starts.
     */
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxScript.tla Open, KillScripts, KillCall, CleanScripts, CleanCalls
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla MarkedAll, Stop, TimeLimit
    async endCalls(input: {
        readonly sessionId: string;
        readonly which: (call: ManagedToolCallRecord) => boolean;
        readonly catalog: ToolsSandboxCatalog;
        readonly workspace?: ToolsSandboxWorkspace | null;
        readonly inTurn?: (call: ManagedToolCallRecord, end: () => Promise<void>) => Promise<void>;
        /** Takes the channel only while this holds. */
        readonly workflowStep?: WorkflowStepOfCall;
        readonly own?: Partial<ToolsSandboxTurnChannel> & Pick<ToolsSandboxTurnChannel, "leaseEpoch">;
        /** Asked before each step that changes something. False: this worker lost the session, so the rest stays as it is, in `left`. */
        readonly mayAct?: () => boolean;
        readonly signal?: AbortSignal;
    }): Promise<{ readonly left: readonly string[]; readonly leaseEpoch?: number }> {
        const { own, inTurn, sessionId } = input;
        const mayAct = input.mayAct ?? (() => true);
        const named = (await this._liveMemberCalls(sessionId))
            .filter((call) => (own?.lifetimeId === undefined || call.lifetimeId === own.lifetimeId) && input.which(call));
        let leaseEpoch = own?.leaseEpoch;
        if (own && named.length > 0) await this._verifyCurrentChannelAuthority(sessionId, named[0]!.lifetimeId, "agent", own.leaseEpoch, true);
        const step = own ? undefined : input.workflowStep;
        const early = step?.attempt === undefined ? named : named.filter((call) => (attemptOfWorkflowCall(call.callId) ?? Infinity) <= step.attempt!);
        if (mayAct()) await Promise.all(early.map((call) => this._markCancel(call, step)));
        const target = { sessionId, role: "agent" as const, catalog: input.catalog, mayAct,
            ...(input.workspace !== undefined ? { workspace: input.workspace } : {}), ...(input.signal ? { signal: input.signal } : {}) };
        const end = async (call: ManagedToolCallRecord): Promise<void> => {
            if (!mayAct()) return;
            try {
                await this.cancelCall({ ...target, callId: call.callId, marked: early.includes(call), ownLeaseEpoch: leaseEpoch });
            } catch (err) {
                if (mayAct() && isToolsSandboxProviderError(err) && err.code === "STALE_EPOCH") throw err;
            }
        };
        if (named.length > 0 && mayAct()) {
            let reached = true;
            if (leaseEpoch === undefined) {
                // Once, before the first cancel: a cancel that fails says nothing about the channel.
                try {
                    leaseEpoch = (await this._acquireChannel({ ...target, intent: "reconcile", ...(input.workflowStep ? { workflowStep: input.workflowStep } : {}) })).cached.member.leaseEpoch;
                } catch (err) {
                    if (!isPodGoneError(err)) {
                        if (!(isToolsSandboxProviderError(err) && err.code === "STALE_EPOCH") && mayAct()) {
                            await Promise.all(named.map((call) => this._writeRow(call, rowWithoutEnd(call, "unknown")).catch(() => false)));
                        }
                        throw err;
                    }
                    reached = false;
                }
            }
            if (reached) {
                const scripts = named.filter((call) => call.toolName === WORKFLOW_SCRIPT_CALL_NAME);
                for (const call of scripts) await end(call);
                const others = named.filter((call) => !scripts.includes(call));
                const ends = others.map((call) => (inTurn ? inTurn(call, () => end(call)) : end(call)));
                for (const { reason } of (await Promise.allSettled(ends)) as readonly { readonly reason?: unknown }[]) if (reason) throw reason;
            }
        }
        const rows = await Promise.all(named.map(async (call) => await this._journal.getCall(call) ?? call));
        return {
            left: rows.filter((call) => call.status === "pending" || call.jobTreeState !== "exited").map((call) => call.callId),
            ...(leaseEpoch !== undefined ? { leaseEpoch } : {}),
        };
    }

    /** Writes down that the call is to end. A mark that fails does not stop the cancel, but a step that went on does. */
    private async _markCancel(call: ManagedToolCallRecord, step?: WorkflowStepOfCall): Promise<void> {
        try {
            await this._journal.markCancelRequested?.(call, step);
        } catch (error) {
            if (step && isToolsSandboxProviderError(error) && error.code === "STALE_EPOCH") throw error;
            console.warn("[ToolsSandbox] A cancelled call ends without its cancel mark: the database refused it, or did not write it in time.");
        }
    }

    /**
     * Ends one call: writes down that it is to end, and asks the sandbox until its processes have ended, for a few seconds. Then it
     * closes the row in any case, and what still runs ends through the Cleanup pass, or with the pod. `found: false`: no row exists, and nothing was asked.
     */
    async cancelCall(input: {
        readonly sessionId: string;
        readonly role: ToolsSandboxMemberRole;
        readonly callId: string;
        readonly catalog: ToolsSandboxCatalog;
        readonly workspace?: ToolsSandboxWorkspace | null;
        /** Refused with STALE_EPOCH unless this worker has the channel with exactly this epoch. */
        readonly ownLeaseEpoch?: number;
        /** The caller has written the cancel mark, or tried to. */
        readonly marked?: boolean;
        /** Asked again after each wait, before a step that changes something. False: refused with STALE_EPOCH. */
        readonly mayAct?: () => boolean;
        readonly signal?: AbortSignal;
    }): Promise<{ readonly callId: string; readonly found: boolean; readonly jobTreeState: ManagedToolCallJobState }> {
        // TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla Stop
        // TLA+: docs/formal/tools-sandbox/ToolsSandboxCatalogDiscovery.tla ReconcileLookupOrCancelWithoutDiscovery
        // Check journal before acquiring so cancelling an unknown callId never triggers an acquire on an uncreated allocation.
        const initialRow = await this._authority.requireSessionSandboxBinding(input.sessionId);
        if (initialRow.kind === "null" || !initialRow.sandboxId) {
            throw new ToolsSandboxError({
                code: "INVALID_INPUT",
                retryable: false,
                message: `Session "${input.sessionId}" is a direct Worker (null) session, not managed.`,
            });
        }
        if (initialRow.membershipState !== "active") {
            throw new ToolsSandboxError({
                code: "SANDBOX_DETACHED",
                retryable: false,
                message: `Session "${input.sessionId}" membership is ${initialRow.membershipState}.`,
            });
        }
        const record = await this._journal.getCall({
            sandboxId: initialRow.sandboxId,
            lifetimeId: initialRow.lifetimeId,
            role: input.role,
            callId: input.callId,
        });
        if (!record) {
            return { callId: input.callId, found: false, jobTreeState: "unknown" };
        }
        const requireMayAct = (): void => {
            if (input.mayAct?.() !== false) return;
            throw new ToolsSandboxProviderError({ code: "STALE_EPOCH", retryable: TOOLS_SANDBOX_PROVIDER_ERROR_RETRYABLE.STALE_EPOCH,
                message: "This worker lost the session while it ended a call." });
        };
        requireMayAct();
        // Nothing of it is left. Its pod can be gone, and a new one does not know it. A read that failed says so without a proof (_failRead).
        const proven = record.status !== "failed" || record.executionClass !== "read";
        if (record.status !== "pending" && record.jobTreeState === "exited" && proven) return { callId: input.callId, found: true, jobTreeState: "exited" };
        if (!input.marked) await this._markCancel(record);
        // TLA+: docs/formal/tools-sandbox/ToolsSandboxMembers.tla Cancels
        let cached: CachedChannelHandle;
        try {
            ({ cached } = await this._acquireChannel({
                sessionId: input.sessionId,
                role: input.role,
                catalog: input.catalog,
                workspace: input.workspace,
                intent: "reconcile",
                ...(input.ownLeaseEpoch !== undefined ? { ownLeaseEpoch: input.ownLeaseEpoch } : {}),
                signal: input.signal,
            }));
        } catch (err) {
            // The confirmed release of the pod ends its calls, and writes it.
            if (!isNoAllocationReconcileError(err)) {
                if (!(isToolsSandboxProviderError(err) && err.code === "STALE_EPOCH") && input.mayAct?.() !== false) await this._writeRow(record, rowWithoutEnd(record, "unknown")).catch(() => false);
                throw err;
            }
            return { callId: input.callId, found: true, jobTreeState: (await this._journal.getCall(record) ?? record).jobTreeState };
        }
        requireMayAct();
        const at = { cached };
        let row: ManagedToolCallRecord = record;
        const deadline = Date.now() + this._stopPollMaxMs;
        let heard: ToolsSandboxAnswer | null = null;
        for (let round = 0; ; round += 1) {
            const asked = await this._ask({ ...row, cancelRequested: true }, at, { catalog: input.catalog, workspace: input.workspace, ownLeaseEpoch: input.ownLeaseEpoch,
                signal: input.signal, cancelled: round > 0 });
            requireMayAct();
            if ("replaced" in asked) return { callId: input.callId, found: true, jobTreeState: (await this._journal.getCall(record) ?? record).jobTreeState };
            if ("stale" in asked) throw asked.stale;
            if ("gone" in asked) await this._reportAllocationLostSafe(record.sandboxId, callRefForRecord(record).allocationId);
            const answer = "answer" in asked ? asked.answer : "gone" in asked ? NO_RESULT : null;
            if (answer) await this._writeAnswer({ ...row, cancelRequested: true }, answer);
            row = await this._journal.getCall(record) ?? row;
            heard = answer;
            const over = row.status !== "pending" && row.jobTreeState === "exited";
            if (over || answer?.tree !== "running" || Date.now() >= deadline || input.signal?.aborted) break;
            await waitAbortable(Math.min(this._lookupPollIntervalMs, 200), input.signal);
        }
        if (await this._writeRow(row, rowWithoutEnd(row, heard?.tree ?? "unknown"))) row = await this._journal.getCall(record) ?? row;
        return { callId: input.callId, found: true, jobTreeState: row.status === "pending" ? "running" : row.jobTreeState };
    }

    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCatalogDiscovery.tla ReconcileLookupOrCancelWithoutDiscovery
    async readOutput(input: {
        readonly sessionId: string;
        readonly role: ToolsSandboxMemberRole;
        readonly handle: string;
        readonly offset: number;
        readonly limit: number;
        readonly catalog: ToolsSandboxCatalog;
        readonly workspace?: ToolsSandboxWorkspace | null;
        /** Refused with STALE_EPOCH unless this worker has the channel with exactly this epoch. */
        readonly ownLeaseEpoch?: number;
        readonly signal?: AbortSignal;
    }): Promise<Uint8Array> {
        // Check that the output handle belongs to a journal record of this session BEFORE acquiring
        // (mirrors cancelCall so stale/foreign handles never trigger reconcile acquire or mark a starting sandbox lost).
        const row = await this._authority.requireSessionSandboxBinding(input.sessionId);
        if (row.kind === "null" || !row.sandboxId) {
            throw new ToolsSandboxError({
                code: "INVALID_INPUT",
                retryable: false,
                message: `Session "${input.sessionId}" has no managed tools sandbox.`,
            });
        }
        if (row.membershipState !== "active") {
            throw new ToolsSandboxError({
                code: "SANDBOX_DETACHED",
                retryable: false,
                message: `Session "${input.sessionId}" membership is ${row.membershipState}.`,
            });
        }
        if (this._journal.hasOutputHandle) {
            const owned = await this._journal.hasOutputHandle({
                sandboxId: row.sandboxId,
                lifetimeId: row.lifetimeId,
                role: input.role,
                outputHandle: input.handle,
            });
            if (!owned) {
                throw new ToolsSandboxProviderError({
                    code: "OUTPUT_EXPIRED",
                    retryable: false,
                    message: `Output handle "${input.handle}" does not belong to any recorded call for session "${input.sessionId}".`,
                });
            }
        }
        // TLA+: docs/formal/tools-sandbox/ToolsSandboxMembers.tla Asks
        let cached: CachedChannelHandle;
        try {
            ({ cached } = await this._acquireChannel({
                sessionId: input.sessionId,
                role: input.role,
                catalog: input.catalog,
                workspace: input.workspace,
                intent: "reconcile",
                ...(input.ownLeaseEpoch !== undefined ? { ownLeaseEpoch: input.ownLeaseEpoch } : {}),
                signal: input.signal,
            }));
        } catch (err) {
            // No allocation exists -> refuse cleanly without minting compute or reporting loss.
            if (isNoAllocationReconcileError(err)) {
                throw new ToolsSandboxProviderError({
                    code: "OUTPUT_EXPIRED",
                    retryable: false,
                    message: `Output handle "${input.handle}" is unavailable because this sandbox has no active allocation.`,
                });
            }
            throw err;
        }
        return cached.handle.sandbox.readOutput(
            input.handle,
            input.offset,
            input.limit,
            input.signal ?? new AbortController().signal,
        );
    }

    /** Starts the sandbox of a session, or joins a start that somebody else made. It runs no command. */
    async startSandbox(input: {
        readonly sessionId: string;
        readonly expected?: { readonly lifetimeId: string; readonly sandboxId: string };
        readonly role: ToolsSandboxMemberRole;
        readonly catalog: ToolsSandboxCatalog;
        /** Null: the session has no folder. */
        readonly workspace: ToolsSandboxWorkspace | null;
        readonly definitions?: ToolsSandboxTurnDefinitions;
        readonly workflowStep?: WorkflowStepOfCall;
        readonly signal?: AbortSignal;
    }): Promise<void> {
        await this._acquireChannel(input);
    }

    async notifyDehydrated(sessionId: string): Promise<void> {
        const row = await this._authority.requireSessionSandboxBinding(sessionId);
        if (row.kind === "null" || !row.sandboxId) return;
        const cached = this._channels.get(this._channelCacheKey(row.sessionId, row.lifetimeId, "agent"));
        if (!cached) return;
        const provider = this._providers.get(cached.binding.providerId);
        if (provider?.sessionDehydrated) {
            await provider.sessionDehydrated(cached.binding, cached.member);
        }
        this._channels.delete(this._channelCacheKey(row.sessionId, row.lifetimeId, "agent"));
    }

    async notifyRehydrated(sessionId: string): Promise<void> {
        const row = await this._authority.requireSessionSandboxBinding(sessionId);
        if (row.kind === "null" || !row.sandboxId) return;
        const cached = this._channels.get(this._channelCacheKey(row.sessionId, row.lifetimeId, "agent"));
        if (!cached) return;
        const provider = this._providers.get(cached.binding.providerId);
        if (provider?.sessionRehydrated) {
            await provider.sessionRehydrated(cached.binding, cached.member);
        }
    }
}

export function hashEffectiveGrants(grants: unknown): string {
    return crypto.createHash("sha256").update(canonicalizeJsonRfc8785(grants ?? null), "utf8").digest("hex");
}

// ─── Real CMS-Backed Adapters ──────────────────

function cmsLeaseRowToRecord(row: CheckoutWriterLeaseRow): ToolsSandboxWriterLeaseRecord {
    return {
        checkoutRef: row.checkoutRef,
        holder: {
            sandboxId: row.sandboxId,
            sessionId: row.sessionId,
            lifetimeId: row.lifetimeId,
            role: row.role,
            holderId: row.holderId ?? null,
            callId: row.callId,
            allocationId: row.allocationId,
            startId: row.startId,
            leaseEpoch: row.leaseEpoch,
        },
        state: row.leaseState,
        acquiredAt: row.acquiredAt instanceof Date ? row.acquiredAt.toISOString() : String(row.acquiredAt),
        updatedAt: row.updatedAt instanceof Date ? row.updatedAt.toISOString() : String(row.updatedAt),
    };
}

export function createCmsCheckoutWriterLeaseStore(catalog: PgSessionCatalog): ToolsSandboxWriterLeaseStore {
    const adapter = catalog.asCheckoutWriterLeaseStore();
    return {
        async reserve(req) {
            const res = await (adapter.reserve as any)({
                checkoutRefs: req.checkoutRefs,
                holder: {
                    sandboxId: req.holder.sandboxId ?? null,
                    sessionId: req.holder.sessionId,
                    lifetimeId: req.holder.lifetimeId,
                    role: req.holder.role,
                    ...(req.holder.holderId ? { holderId: req.holder.holderId } : {}),
                    callId: req.holder.callId,
                    allocationId: req.holder.allocationId ?? null,
                    startId: req.holder.startId ?? null,
                    // Unjournaled local control writers carry no channel lease epoch; pass null
                    // instead of defaulting to 1 so CMS skips the channel-epoch fence for them.
                    leaseEpoch: typeof req.holder.leaseEpoch === "number" && Number.isFinite(req.holder.leaseEpoch)
                        ? req.holder.leaseEpoch
                        : null,
                },
                ...(req.allowSameMemberReuse === true ? { allowSameMemberReuse: true } : {}),
            });
            if (res.ok) {
                return { ok: true, reserved: res.leases.map(cmsLeaseRowToRecord) };
            }
            const conflicts = res.conflicts.map(cmsLeaseRowToRecord);
            const fallbackMsg = conflicts.length > 0
                ? formatWorkspaceBusyMessage(conflicts[0].checkoutRef, conflicts[0].state)
                : `WORKSPACE_BUSY: Checkout is reserved by an active write.`;
            return {
                ok: false,
                code: "WORKSPACE_BUSY",
                message: typeof res.message === "string" && res.message.trim().length > 0 ? res.message : fallbackMsg,
                conflicts,
            };
        },
        async transition(req) {
            return adapter.transition({
                checkoutRefs: req.checkoutRefs,
                holder: {
                    sandboxId: req.holder.sandboxId ?? null,
                    sessionId: req.holder.sessionId,
                    lifetimeId: req.holder.lifetimeId,
                    role: req.holder.role,
                    ...(req.holder.holderId ? { holderId: req.holder.holderId } : {}),
                    callId: req.holder.callId,
                },
                leaseState: req.state,
            });
        },
        async release(req) {
            return adapter.release({
                checkoutRefs: req.checkoutRefs,
                holder: {
                    sandboxId: req.holder.sandboxId ?? null,
                    sessionId: req.holder.sessionId,
                    lifetimeId: req.holder.lifetimeId,
                    role: req.holder.role,
                    ...(req.holder.holderId ? { holderId: req.holder.holderId } : {}),
                    callId: req.holder.callId,
                    allocationId: req.holder.allocationId ?? null,
                    startId: req.holder.startId ?? null,
                },
                proof: req.proof,
            });
        },
        async settleMemberLeases(req) {
            return catalog.settleMemberCheckoutWriterLeases({
                checkoutRefs: req.checkoutRefs ?? null,
                sandboxId: req.sandboxId,
                sessionId: req.sessionId,
                lifetimeId: req.lifetimeId,
                role: req.role,
            });
        },
        async list(filter) {
            if (!filter) {
                const rows = await catalog.listCheckoutWriterLeases();
                return rows.map(cmsLeaseRowToRecord);
            }
            if (Array.isArray(filter)) {
                const rows = await catalog.listCheckoutWriterLeases({ checkoutRefs: filter });
                return rows.map(cmsLeaseRowToRecord);
            }
            const f = filter as ToolsSandboxWriterLeaseListFilter;
            const rows = await catalog.listCheckoutWriterLeases({
                ...(f.checkoutRefs ? { checkoutRefs: f.checkoutRefs } : {}),
                ...(f.sandboxId ? { sandboxId: f.sandboxId } : {}),
                ...(f.lifetimeId ? { lifetimeId: f.lifetimeId } : {}),
            });
            return rows.map(cmsLeaseRowToRecord);
        },
    };
}

export function createCmsManagedToolCallJournalStore(catalog: PgSessionCatalog): ManagedToolCallJournalStore {
    return {
        atomicLeaseSettlement: true,
        recordPending: (input) => catalog.recordManagedToolCall({
            ...input,
            pinnedContext: input.pinnedContext as unknown as Record<string, unknown>,
        }) as unknown as Promise<RecordPendingManagedToolCallResult>,
        recordPendingAndReserve: (input) => catalog.recordManagedToolCallAndReserveWriters({
            ...input,
            pinnedContext: input.pinnedContext as unknown as Record<string, unknown>,
        }) as unknown as Promise<RecordPendingManagedToolCallResult>,
        completeCall: (input) => catalog.completeManagedToolCall(input) as unknown as Promise<ManagedToolCallRecord | null>,
        markCancelRequested: (key, step) => catalog.markManagedToolCallCancelRequested(key, step),
        updateJobTreeState: (key, state) => catalog.updateManagedToolCallJobTreeState(key, state) as unknown as Promise<ManagedToolCallRecord | null>,
        getCall: (key) => catalog.getManagedToolCall(key) as unknown as Promise<ManagedToolCallRecord | null>,
        listOutstandingCalls: (filter) => catalog.listOutstandingManagedToolCalls(filter) as unknown as Promise<readonly ManagedToolCallRecord[]>,
        listRunningJobCalls: (filter) => catalog.listRunningManagedJobCalls(filter) as unknown as Promise<readonly ManagedToolCallRecord[]>,
        listCallsOfTurns: (filter) => catalog.listManagedToolCallsOfTurns(filter) as unknown as Promise<ManagedToolCallsOfTurn>,
        hasOutputHandle: (filter) => catalog.hasManagedToolCallOutputHandle(filter),
    };
}

/** `endOfProgram`: asks the runtime if the program of a session has ended. Without it, the word in the row of the session counts. */
export function createCmsToolsSandboxAuthorityStore(catalog: PgSessionCatalog, endOfProgram?: (programId: string) => Promise<unknown>): ToolsSandboxAuthorityStore {
    return {
        requireSessionSandboxBinding: (sessionId) => catalog.requireSessionSandboxBinding(sessionId) as Promise<ToolsSandboxAuthorityBindingRow>,
        getToolsSandbox: (sandboxId) => catalog.getToolsSandbox(sandboxId) as Promise<ToolsSandboxAuthoritySandboxRow | null>,
        beginToolsSandboxAcquire: async (input) => {
            const begin = (more?: { programGoesOn: string }) => catalog.beginToolsSandboxAcquire({ ...input, ...more }) as Promise<BeginToolsSandboxAcquireResult>;
            try {
                return await begin();
            } catch (err) {
                // A session with a schedule says "completed" between two turns. An error is no end: then the pass decides.
                const programId = isToolsSandboxError(err) ? (err.details as { programToAsk?: string } | undefined)?.programToAsk : undefined;
                if (!programId || !endOfProgram || await endOfProgram(programId).catch(() => null) !== null) throw err;
                return await begin({ programGoesOn: programId });
            }
        },
        completeToolsSandboxAcquire: async (input) => { await catalog.completeToolsSandboxAcquire(input); },
        reportToolsSandboxAllocationLost: (input) => catalog.reportToolsSandboxAllocationLost(input),
        hasActiveMemberForSandbox: (sandboxId) => catalog.hasActiveToolsSandboxMember(sandboxId),
        consumeToolsSandboxStoppedNotice: (sessionId, lifetimeId, allocationId) =>
            catalog.consumeToolsSandboxStoppedNotice(sessionId, lifetimeId, allocationId),
    };
}
