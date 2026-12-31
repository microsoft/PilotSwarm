/**
 * In-memory stores of the ToolsSandbox journal, for tests only: no other process sees them. They repeat the rules of the
 * database (cms.ts), so a test of these rules itself runs on PostgreSQL.
 */
import {
    TOOLS_SANDBOX_PROVIDER_ERROR_RETRYABLE,
    ToolsSandboxError,
    ToolsSandboxProviderError,
    type ToolsSandboxAcquireIntent,
    type ToolsSandboxMemberRole,
    type ToolsSandboxProfileSnapshot,
} from "../tools-sandbox.js";
import {
    closedWithoutProof,
    computePinnedContextDigest,
    formatWorkspaceBusyMessage,
    isLiveMemberWriteCall,
    type BeginToolsSandboxAcquireResult,
    type CompleteManagedToolCallInput,
    type ManagedToolCallJobState,
    type ManagedToolCallJournalStore,
    type ManagedToolCallKey,
    type ManagedToolCallRecord,
    type RecordPendingAndReserveInput,
    type RecordPendingManagedToolCallInput,
    type RecordPendingManagedToolCallResult,
    type ReserveToolsSandboxWritersResult,
    type ToolsSandboxAuthorityBindingRow,
    type ToolsSandboxAuthoritySandboxRow,
    type ToolsSandboxAuthorityStore,
    type ToolsSandboxWriterHolder,
    type ToolsSandboxWriterLeaseListFilter,
    type ToolsSandboxWriterLeaseRecord,
    type ToolsSandboxWriterLeaseState,
    type ToolsSandboxWriterLeaseStore,
    type ToolsSandboxWriterReleaseProof,
} from "../tools-sandbox-journal.js";
import { otherPortalWaits } from "../tools-sandbox-call-end.js";
import {
    invalidWorkspaceInput,
    sameLeaseHolder,
    sortLexicalUnique,
    type CheckoutWriterHolderKey,
    type CheckoutWriterLeaseRecord,
    type CheckoutWriterLeaseStore,
    type ReleaseCheckoutWritersProof,
    type ReleaseCheckoutWritersRequest,
    type ReserveCheckoutWritersRequest,
    type ReserveCheckoutWritersResult,
    type TransitionCheckoutWritersRequest,
} from "../tools-sandbox-workspace.js";

const ALLOWED_RELEASE_PROOFS = new Set<ReleaseCheckoutWritersProof>([
    "call_exited",
    "job_tree_exited",
    "member_detached",
    "resource_released",
    "portal_write_finished",
]);

function callKeyStr(key: ManagedToolCallKey): string {
    return `${key.sandboxId}\0${key.lifetimeId}\0${key.role}\0${key.callId}`;
}

function sameHolder(a: ToolsSandboxWriterHolder, b: ToolsSandboxWriterHolder): boolean {
    return (a.sandboxId ?? null) === (b.sandboxId ?? null)
        && a.sessionId === b.sessionId
        && a.lifetimeId === b.lifetimeId
        && a.role === b.role
        && a.callId === b.callId;
}

function isSameMemberAgentReuse(
    existing: ToolsSandboxWriterLeaseRecord,
    holder: ToolsSandboxWriterHolder,
    allowSameMemberReuse: boolean | undefined,
): boolean {
    return allowSameMemberReuse === true
        && holder.role === "agent"
        && (existing.holder.sandboxId ?? null) === (holder.sandboxId ?? null)
        && existing.holder.sessionId === holder.sessionId
        && existing.holder.lifetimeId === holder.lifetimeId
        && existing.holder.role === "agent"
        && !String(existing.holder.callId ?? "").startsWith("art:")
        && (existing.state === "active" || existing.state === "job_running")
        && existing.holder.callId !== holder.callId;
}

function cloneLease(record: CheckoutWriterLeaseRecord): CheckoutWriterLeaseRecord {
    return { ...record };
}

export class InMemoryManagedToolCallJournalStore implements ManagedToolCallJournalStore {
    private readonly _rows = new Map<string, ManagedToolCallRecord>();
    private _leases: InMemoryToolsSandboxWriterLeaseStore | null = null;

    /** Bind the paired in-memory lease store so recordPendingAndReserve runs in one synchronous step. */
    attachWriterLeases(leases: InMemoryToolsSandboxWriterLeaseStore): void {
        this._leases = leases;
    }

    private _recordPendingSync(input: RecordPendingManagedToolCallInput): RecordPendingManagedToolCallResult {
        const key = callKeyStr(input);
        const expectedDigest = input.pinnedContextDigest ?? computePinnedContextDigest(input.pinnedContext);
        const existing = this._rows.get(key);
        if (existing) {
            if (existing.inputHash !== input.inputHash || existing.pinnedContextDigest !== expectedDigest) {
                throw new ToolsSandboxProviderError({
                    code: "CALL_CONFLICT",
                    retryable: TOOLS_SANDBOX_PROVIDER_ERROR_RETRYABLE.CALL_CONFLICT,
                    message: `Call "${input.callId}" already recorded with a different inputHash or pinned execution context.`,
                });
            }
            return { kind: "existing", record: existing };
        }
        const now = new Date().toISOString();
        const record: ManagedToolCallRecord = {
            sandboxId: input.sandboxId,
            lifetimeId: input.lifetimeId,
            role: input.role,
            callId: input.callId,
            sessionId: input.sessionId,
            turnId: input.turnId,
            sourceCallId: input.sourceCallId,
            toolName: input.toolName,
            executionClass: input.executionClass,
            inputHash: input.inputHash,
            argumentsCanonical: input.argumentsCanonical ?? null,
            pinnedContext: structuredClone(input.pinnedContext),
            pinnedContextDigest: expectedDigest,
            originalAllocationId: input.allocationId,
            originalStartId: input.startId,
            originalLeaseEpoch: input.leaseEpoch,
            status: "pending",
            jobTreeState: "running",
            outcome: null,
            exitCode: null,
            outputHandle: null,
            createdAt: now,
            updatedAt: now,
        };
        this._rows.set(key, record);
        return { kind: "created", record };
    }

    async recordPending(input: RecordPendingManagedToolCallInput): Promise<RecordPendingManagedToolCallResult> {
        return this._recordPendingSync(input);
    }

    /**
     * Single synchronous step matching PostgreSQL `recordPendingAndReserve` — checks
     * existing journal row, reserves checkout writer leases, and inserts the pending journal row
     * with ZERO awaits in between so no sibling settle can interleave and delete the lease.
     */
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla Order
    async recordPendingAndReserve(input: RecordPendingAndReserveInput): Promise<RecordPendingManagedToolCallResult> {
        const key = callKeyStr(input);
        const expectedDigest = input.pinnedContextDigest ?? computePinnedContextDigest(input.pinnedContext);
        const existing = this._rows.get(key);
        if (existing) {
            if (existing.inputHash !== input.inputHash || existing.pinnedContextDigest !== expectedDigest) {
                throw new ToolsSandboxProviderError({
                    code: "CALL_CONFLICT",
                    retryable: TOOLS_SANDBOX_PROVIDER_ERROR_RETRYABLE.CALL_CONFLICT,
                    message: `Call "${input.callId}" already recorded with a different inputHash or pinned execution context.`,
                });
            }
            return { kind: "existing", record: existing };
        }
        if (input.executionClass === "write" && input.checkoutRefs.length > 0) {
            if (!this._leases) throw new Error("This journal has no locks. Use createInMemoryToolsSandboxStores().");
            const leaseRes = this._leases.reserveSync({
                checkoutRefs: input.checkoutRefs,
                holder: {
                    sandboxId: input.sandboxId,
                    sessionId: input.sessionId,
                    lifetimeId: input.lifetimeId,
                    role: input.role,
                    holderId: input.holderId,
                    callId: input.callId,
                    allocationId: input.allocationId,
                    startId: input.startId,
                    leaseEpoch: input.leaseEpoch,
                },
                allowSameMemberReuse: input.role === "agent",
            });
            if (!leaseRes.ok) {
                throw new ToolsSandboxError({
                    code: "WORKSPACE_BUSY",
                    retryable: true,
                    message: leaseRes.message,
                });
            }
        }
        return this._recordPendingSync(input);
    }

    async completeCall(input: CompleteManagedToolCallInput): Promise<ManagedToolCallRecord | null> {
        const key = callKeyStr(input);
        const existing = this._rows.get(key);
        if (!existing) {
            throw new ToolsSandboxError({
                code: "INVALID_INPUT",
                retryable: false,
                message: `Managed call "${input.callId}" does not exist in journal.`,
            });
        }
        if ((existing.status !== "pending" && !(input.status === "completed" && closedWithoutProof(existing))) || (input.toldByCaller && existing.cancelRequested)) return null;
        const updated: ManagedToolCallRecord = {
            ...existing,
            status: input.status,
            jobTreeState: input.jobTreeState,
            outcome: input.outcome,
            exitCode: input.exitCode ?? existing.exitCode,
            outputHandle: input.outputHandle ?? existing.outputHandle,
            updatedAt: new Date().toISOString(),
        };
        this._rows.set(key, updated);
        return updated;
    }

    async updateJobTreeState(key: ManagedToolCallKey, jobTreeState: ManagedToolCallJobState): Promise<ManagedToolCallRecord | null> {
        const str = callKeyStr(key);
        const existing = this._rows.get(str);
        if (!existing) return null;
        // Never overwrite proven `exited` back to `running` or `unknown`.
        if (existing.jobTreeState === "exited" && jobTreeState !== "exited") {
            return existing;
        }
        const updated: ManagedToolCallRecord = {
            ...existing,
            jobTreeState,
            updatedAt: new Date().toISOString(),
        };
        this._rows.set(str, updated);
        return updated;
    }

    async markCancelRequested(key: ManagedToolCallKey): Promise<void> {
        const k = callKeyStr(key);
        const cur = this._rows.get(k);
        if (!cur || (cur.status !== "pending" && cur.jobTreeState === "exited")) return;
        this._rows.set(k, { ...cur, cancelRequested: true });
    }

    async getCall(key: ManagedToolCallKey): Promise<ManagedToolCallRecord | null> {
        return this._rows.get(callKeyStr(key)) ?? null;
    }

    async listOutstandingCalls(filter: {
        readonly sandboxId: string;
        readonly lifetimeId: string;
        readonly role?: ToolsSandboxMemberRole;
    }): Promise<readonly ManagedToolCallRecord[]> {
        const out: ManagedToolCallRecord[] = [];
        for (const rec of this._rows.values()) {
            if (rec.sandboxId !== filter.sandboxId || rec.lifetimeId !== filter.lifetimeId) continue;
            if (filter.role && rec.role !== filter.role) continue;
            if (rec.status === "pending") {
                out.push(rec);
            }
        }
        return out;
    }

    async listRunningJobCalls(filter: {
        readonly sandboxId: string;
        readonly lifetimeId: string;
        readonly role?: ToolsSandboxMemberRole;
    }): Promise<readonly ManagedToolCallRecord[]> {
        const out: ManagedToolCallRecord[] = [];
        for (const rec of this._rows.values()) {
            if (rec.sandboxId !== filter.sandboxId || rec.lifetimeId !== filter.lifetimeId) continue;
            if (filter.role && rec.role !== filter.role) continue;
            if (rec.status !== "pending" && rec.jobTreeState !== "exited") {
                out.push(rec);
            }
        }
        return out;
    }

    /** Synchronous member snapshot used by InMemoryToolsSandboxWriterLeaseStore for atomic settle/reserve. */
    listMemberCallsSync(filter: {
        readonly sandboxId: string;
        readonly lifetimeId: string;
        readonly role?: ToolsSandboxMemberRole;
    }): readonly ManagedToolCallRecord[] {
        const out: ManagedToolCallRecord[] = [];
        for (const rec of this._rows.values()) {
            if (rec.sandboxId !== filter.sandboxId || rec.lifetimeId !== filter.lifetimeId) continue;
            if (filter.role && rec.role !== filter.role) continue;
            out.push(rec);
        }
        return out;
    }

    async hasOutputHandle(filter: {
        readonly sandboxId: string;
        readonly lifetimeId: string;
        readonly role: ToolsSandboxMemberRole;
        readonly outputHandle: string;
    }): Promise<boolean> {
        for (const rec of this._rows.values()) {
            if (rec.sandboxId === filter.sandboxId
                && rec.lifetimeId === filter.lifetimeId
                && rec.role === filter.role
                && rec.outputHandle === filter.outputHandle) {
                return true;
            }
        }
        return false;
    }

    async listAll(): Promise<readonly ManagedToolCallRecord[]> {
        return [...this._rows.values()];
    }
}

export class InMemoryToolsSandboxAuthorityStore implements ToolsSandboxAuthorityStore {
    private readonly _sandboxes = new Map<string, ToolsSandboxAuthoritySandboxRow>();
    private readonly _bindings = new Map<string, ToolsSandboxAuthorityBindingRow>();
    private _journal: InMemoryManagedToolCallJournalStore | null = null;
    private _leases: InMemoryToolsSandboxWriterLeaseStore | null = null;
    private _allocSeq = 0;

    /** Pair in-memory journal & lease store so reportToolsSandboxAllocationLost mirrors PostgreSQL atomically. */
    attachStores(opts: {
        journal?: InMemoryManagedToolCallJournalStore | null;
        writerLeases?: InMemoryToolsSandboxWriterLeaseStore | null;
    }): void {
        if (opts.journal !== undefined) this._journal = opts.journal;
        if (opts.writerLeases !== undefined) this._leases = opts.writerLeases;
    }

    registerDedicatedSandbox(opts: {
        sandboxId: string;
        ownerId: string;
        providerId: string;
        profileId: string;
        profileRevision: string;
        profileSnapshot?: ToolsSandboxProfileSnapshot | null;
        workspaceRef?: string | null;
        workspaceRevision?: string | null;
    }): void {
        this._sandboxes.set(opts.sandboxId, {
            sandboxId: opts.sandboxId,
            ownerId: opts.ownerId,
            lifetime: "dedicated",
            providerId: opts.providerId,
            profileId: opts.profileId,
            profileRevision: opts.profileRevision,
            profileSnapshot: opts.profileSnapshot ?? null,
            workspaceRef: opts.workspaceRef ?? null,
            workspaceRevision: opts.workspaceRevision ?? null,
            computeState: "stopped",
            allocationId: null,
            version: 1,
        });
    }

    registerSharedSandbox(opts: {
        sandboxId: string;
        ownerId: string;
        providerId: string;
        profileId: string;
        profileRevision: string;
        profileSnapshot?: ToolsSandboxProfileSnapshot | null;
        workspaceRef?: string | null;
        workspaceRevision?: string | null;
    }): void {
        this._sandboxes.set(opts.sandboxId, {
            sandboxId: opts.sandboxId,
            ownerId: opts.ownerId,
            lifetime: "shared",
            providerId: opts.providerId,
            profileId: opts.profileId,
            profileRevision: opts.profileRevision,
            profileSnapshot: opts.profileSnapshot ?? null,
            workspaceRef: opts.workspaceRef ?? null,
            workspaceRevision: opts.workspaceRevision ?? null,
            computeState: "stopped",
            allocationId: null,
            version: 1,
        });
    }

    bindSession(opts: {
        sessionId: string;
        lifetimeId: string;
        kind: "null" | "dedicated" | "shared";
        sandboxId?: string | null;
        membershipState?: "active" | "detaching" | "detached" | "revoked";
        effectiveGrants?: Record<string, unknown>;
    }): void {
        this._bindings.set(opts.sessionId, {
            sessionId: opts.sessionId,
            lifetimeId: opts.lifetimeId,
            kind: opts.kind,
            sandboxId: opts.sandboxId ?? null,
            membershipState: opts.membershipState ?? "active",
            agentOwnerId: null,
            agentLeaseEpoch: 0,
            agentStartId: null,
            controlOwnerId: null,
            controlLeaseEpoch: 0,
            controlStartId: null,
            acquireAttempted: false,
            effectiveGrants: opts.effectiveGrants ?? {},
        });
    }

    setMembershipState(sessionId: string, lifetimeId: string, state: "active" | "detaching" | "detached" | "revoked"): void {
        const cur = this._bindings.get(sessionId);
        if (cur && cur.lifetimeId === lifetimeId) {
            this._bindings.set(sessionId, { ...cur, membershipState: state });
        }
    }

    async requireSessionSandboxBinding(sessionId: string): Promise<ToolsSandboxAuthorityBindingRow> {
        const row = this._bindings.get(sessionId);
        if (!row) {
            throw new ToolsSandboxError({
                code: "SANDBOX_BINDING_MISSING",
                retryable: false,
                message: `No sandbox binding found for session "${sessionId}".`,
            });
        }
        const sb = row.sandboxId ? this._sandboxes.get(row.sandboxId) : undefined;
        return {
            ...row,
            sandboxComputeState: sb?.computeState ?? null,
            sandboxAllocationId: sb?.allocationId ?? null,
        };
    }

    async getToolsSandbox(sandboxId: string): Promise<ToolsSandboxAuthoritySandboxRow | null> {
        return this._sandboxes.get(sandboxId) ?? null;
    }

    async beginToolsSandboxAcquire(input: {
        sessionId: string;
        lifetimeId: string;
        role: ToolsSandboxMemberRole;
        ownerId: string;
        forceEpochAdvance?: boolean;
        intent?: ToolsSandboxAcquireIntent;
        expectedProfileRevision?: string | null;
        repinProfileRevision?: string | null;
        repinProfileSnapshot?: ToolsSandboxProfileSnapshot | null;
        expectedLeaseEpoch?: number;
    }): Promise<BeginToolsSandboxAcquireResult> {
        // TLA+: docs/formal/session-consistency/TurnConsistency.tla BeginSandboxAcquire
        const binding = this._bindings.get(input.sessionId);
        if (!binding || binding.lifetimeId !== input.lifetimeId) {
            throw new ToolsSandboxError({
                code: "SANDBOX_BINDING_MISSING",
                retryable: false,
                message: `Sandbox binding missing for (${input.sessionId}, ${input.lifetimeId}).`,
            });
        }
        if (binding.membershipState !== "active") {
            throw new ToolsSandboxError({
                code: "SANDBOX_DETACHED",
                retryable: false,
                message: `Session "${input.sessionId}" is ${binding.membershipState}.`,
            });
        }
        if (!binding.sandboxId || binding.kind === "null") {
            throw new ToolsSandboxError({
                code: "INVALID_INPUT",
                retryable: false,
                message: `Session "${input.sessionId}" has no managed sandbox.`,
            });
        }
        const sb = this._sandboxes.get(binding.sandboxId);
        if (!sb) {
            throw new ToolsSandboxError({
                code: "SANDBOX_BINDING_MISSING",
                retryable: false,
                message: `Sandbox "${binding.sandboxId}" does not exist.`,
            });
        }
        if (sb.computeState === "stopping") {
            throw new ToolsSandboxError({
                code: "SANDBOX_BUSY",
                retryable: true,
                message: `Sandbox "${sb.sandboxId}" compute is currently stopping; retry shortly.`,
                details: { reason: "stopping" },
            });
        }
        if (sb.computeState !== "stopped" && sb.computeState !== "starting" && sb.computeState !== "running") {
            throw new ToolsSandboxError({
                code: "SANDBOX_DETACHED",
                retryable: false,
                message: `Sandbox "${sb.sandboxId}" is in state "${sb.computeState}".`,
            });
        }

        if (!sb.allocationId && input.intent === "reconcile") {
            throw new ToolsSandboxError({
                code: "INVALID_INPUT",
                retryable: false,
                message: `Sandbox "${sb.sandboxId}" has no active allocation to reconcile.`,
                details: { noAllocation: true },
            });
        }
        const allocationId = sb.allocationId ?? `alloc-${++this._allocSeq}-${sb.sandboxId}`;
        const mintingNewAllocation = !sb.allocationId;
        if (mintingNewAllocation
            && typeof input.expectedProfileRevision === "string"
            && input.expectedProfileRevision.length > 0
            && sb.profileRevision !== input.expectedProfileRevision) {
            throw new ToolsSandboxError({
                code: "SANDBOX_BUSY",
                retryable: true,
                message: `Sandbox "${sb.sandboxId}" profile revision changed concurrently; retry acquire.`,
                details: { reason: "profile_revision_changed" },
            });
        }
        const prevRev = sb.profileRevision;
        const nextRev = mintingNewAllocation && typeof input.repinProfileRevision === "string" && input.repinProfileRevision.trim().length > 0
            ? input.repinProfileRevision.trim()
            : prevRev;
        const repinnedFromRevision = mintingNewAllocation && nextRev !== prevRev ? prevRev : undefined;
        // TLA+: docs/formal/tools-sandbox/ToolsSandboxCatalogDiscovery.tla CommitStoppedMintSnapshot
        const nextSb: ToolsSandboxAuthoritySandboxRow = {
            ...sb,
            allocationId,
            profileRevision: nextRev,
            profileSnapshot: mintingNewAllocation && input.repinProfileSnapshot ? input.repinProfileSnapshot : (sb.profileSnapshot ?? null),
            computeState: sb.computeState === "stopped" ? "starting" : sb.computeState,
        };
        this._sandboxes.set(sb.sandboxId, nextSb);

        const currentOwner = input.role === "agent" ? binding.agentOwnerId : binding.controlOwnerId;
        const currentEpoch = input.role === "agent" ? binding.agentLeaseEpoch : binding.controlLeaseEpoch;
        // Exact-holder zero-takeover reconcile fence (accepts same owner with epoch >= expected).
        if (input.expectedLeaseEpoch !== undefined) {
            if (currentOwner !== input.ownerId || currentEpoch < input.expectedLeaseEpoch) {
                throw new ToolsSandboxProviderError({
                    code: "STALE_EPOCH",
                    retryable: false,
                    message: `Channel (${input.role}) holder (${currentOwner ?? "none"}, epoch ${currentEpoch}) no longer matches (${input.ownerId}, epoch >= ${input.expectedLeaseEpoch}); leaving recovery to active owner.`,
                });
            }
            if (input.forceEpochAdvance !== true) return {
                sandbox: nextSb,
                binding: {
                    sandboxId: nextSb.sandboxId,
                    allocationId,
                    providerId: nextSb.providerId,
                    profileId: nextSb.profileId,
                    profileRevision: nextSb.profileRevision,
                    ownerId: nextSb.ownerId,
                    lifetime: nextSb.lifetime,
                },
                member: {
                    sessionId: input.sessionId,
                    lifetimeId: input.lifetimeId,
                    role: input.role,
                    leaseEpoch: currentEpoch,
                },
            };
        }
        if (input.role === "control" && currentOwner && currentOwner !== input.ownerId) {
            const open = this._journal?.listMemberCallsSync({ sandboxId: sb.sandboxId, lifetimeId: input.lifetimeId, role: "control" }).filter((call) => call.status === "pending") ?? [];
            const message = otherPortalWaits(open.map((call) => ({ ...call, ageMs: Date.now() - Date.parse(call.createdAt) })));
            if (message) throw new ToolsSandboxError({ code: "WORKSPACE_BUSY", retryable: true, message });
        }
        // Same owner reconnecting keeps its active epoch.
        const sameOwnerReconnect = currentEpoch > 0 && currentOwner === input.ownerId && input.forceEpochAdvance !== true;
        const nextEpoch = sameOwnerReconnect ? currentEpoch : currentEpoch + 1;

        const nextBinding: ToolsSandboxAuthorityBindingRow = input.role === "agent"
            ? { ...binding, agentOwnerId: input.ownerId, agentLeaseEpoch: nextEpoch, acquireAttempted: true }
            : { ...binding, controlOwnerId: input.ownerId, controlLeaseEpoch: nextEpoch, acquireAttempted: true };
        this._bindings.set(input.sessionId, nextBinding);

        return {
            binding: {
                sandboxId: nextSb.sandboxId,
                allocationId,
                providerId: nextSb.providerId,
                profileId: nextSb.profileId,
                profileRevision: nextSb.profileRevision,
                ownerId: nextSb.ownerId,
                lifetime: nextSb.lifetime,
            },
            member: {
                sessionId: input.sessionId,
                lifetimeId: input.lifetimeId,
                role: input.role,
                leaseEpoch: nextEpoch,
            },
            sandbox: nextSb,
            ...(repinnedFromRevision ? { repinnedFromRevision } : {}),
        };
    }

    async completeToolsSandboxAcquire(input: {
        sandboxId: string;
        sessionId: string;
        lifetimeId: string;
        role: ToolsSandboxMemberRole;
        leaseEpoch: number;
        allocationId: string;
        startId: string;
        workspaceRevision: string | null;
    }): Promise<void> {
        // TLA+: docs/formal/session-consistency/TurnConsistency.tla CompleteSandboxAcquire
        const binding = this._bindings.get(input.sessionId);
        const sb = this._sandboxes.get(input.sandboxId);
        if (!binding || binding.lifetimeId !== input.lifetimeId || binding.membershipState !== "active") {
            throw new ToolsSandboxError({
                code: "SANDBOX_DETACHED",
                retryable: false,
                message: `Late acquire reply rejected: session "${input.sessionId}" is no longer active.`,
            });
        }
        if (!sb || sb.allocationId !== input.allocationId
            || (sb.computeState !== "starting" && sb.computeState !== "running")) {
            throw new ToolsSandboxProviderError({
                code: "ALLOCATION_LOST",
                retryable: TOOLS_SANDBOX_PROVIDER_ERROR_RETRYABLE.ALLOCATION_LOST,
                message: `Late acquire reply rejected for allocation "${input.allocationId}".`,
            });
        }
        const activeEpoch = input.role === "agent" ? binding.agentLeaseEpoch : binding.controlLeaseEpoch;
        if (activeEpoch !== input.leaseEpoch) {
            throw new ToolsSandboxProviderError({
                code: "STALE_EPOCH",
                retryable: TOOLS_SANDBOX_PROVIDER_ERROR_RETRYABLE.STALE_EPOCH,
                message: `Acquire leaseEpoch ${input.leaseEpoch} superseded by ${activeEpoch}.`,
            });
        }
        this._sandboxes.set(sb.sandboxId, {
            ...sb,
            computeState: "running",
            workspaceRevision: input.workspaceRevision ?? sb.workspaceRevision,
        });
        this._bindings.set(input.sessionId, input.role === "agent"
            ? { ...binding, agentStartId: input.startId }
            : { ...binding, controlStartId: input.startId });
    }

    async reportToolsSandboxAllocationLost(input: {
        sandboxId: string;
        allocationId: string;
        errorCode?: string;
        startFailed?: boolean;
    }): Promise<{ transitioned: boolean }> {
        const sb = this._sandboxes.get(input.sandboxId);
        const transitioned = sb !== undefined && sb.allocationId === input.allocationId
            && (sb.computeState === "starting" || (sb.computeState === "running" && input.errorCode === "ALLOCATION_LOST"));
        if (transitioned) this._sandboxes.set(sb.sandboxId, { ...sb, computeState: "stopping" });
        return { transitioned };
    }

    /** These stores have no cleanup queue. A test calls this for the confirmed release. */
    completeComputeStop(sandboxId: string): void {
        const sb = this._sandboxes.get(sandboxId);
        if (sb?.computeState === "stopping") this._sandboxes.set(sandboxId, { ...sb, computeState: "stopped", allocationId: null, version: sb.version + 1 });
    }

    async hasActiveMemberForSandbox(sandboxId: string): Promise<boolean> {
        for (const row of this._bindings.values()) {
            if (row.sandboxId === sandboxId && row.membershipState === "active") return true;
        }
        return false;
    }
}

export class InMemoryToolsSandboxWriterLeaseStore implements ToolsSandboxWriterLeaseStore {
    private readonly _leases = new Map<string, ToolsSandboxWriterLeaseRecord>();
    private _journal: InMemoryManagedToolCallJournalStore | null;

    constructor(opts?: { journal?: InMemoryManagedToolCallJournalStore | null }) {
        this._journal = opts?.journal ?? null;
        if (this._journal) {
            this._journal.attachWriterLeases(this);
        }
    }

    /** Bind the in-memory journal bidirectionally so reserve/record/settle are atomic inside the store. */
    attachJournal(journal: InMemoryManagedToolCallJournalStore): void {
        this._journal = journal;
        journal.attachWriterLeases(this);
    }

    private _liveMemberCallsSync(sandboxId: string, lifetimeId: string, role: ToolsSandboxMemberRole): readonly ManagedToolCallRecord[] {
        if (!this._journal) return [];
        return this._journal.listMemberCallsSync({ sandboxId, lifetimeId, role }).filter(isLiveMemberWriteCall);
    }

    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla Order
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxSaveLock.tla ReserveLock, OtherTakes
    /** Synchronous core shared by `reserve` and `InMemoryManagedToolCallJournalStore.recordPendingAndReserve`. */
    reserveSync(req: {
        checkoutRefs: readonly string[];
        holder: ToolsSandboxWriterHolder;
        allowSameMemberReuse?: boolean;
    }): ReserveToolsSandboxWritersResult {
        const sorted = [...new Set(req.checkoutRefs.filter((r) => typeof r === "string" && r.length > 0))]
            .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        if (sorted.length === 0) return { ok: true, reserved: [] };

        const jobs = this._journal && req.allowSameMemberReuse && req.holder.role === "agent" && req.holder.sandboxId
            ? this._liveMemberCallsSync(req.holder.sandboxId, req.holder.lifetimeId, "agent").filter((call) => call.status !== "pending") : [];
        const conflicts: ToolsSandboxWriterLeaseRecord[] = [];
        for (const ref of sorted) {
            const existing = this._leases.get(ref);
            if (!existing || sameHolder(existing.holder, req.holder)) continue;
            if (isSameMemberAgentReuse(existing, req.holder, req.allowSameMemberReuse)) {
                continue;
            }
            conflicts.push(existing);
        }
        if (conflicts.length > 0) {
            const first = conflicts[0];
            return {
                ok: false,
                code: "WORKSPACE_BUSY",
                message: formatWorkspaceBusyMessage(first.checkoutRef, first.state),
                conflicts,
            };
        }

        const now = new Date().toISOString();
        const reserved: ToolsSandboxWriterLeaseRecord[] = [];
        for (const ref of sorted) {
            const existing = this._leases.get(ref);
            if (existing) {
                reserved.push(existing);
            } else {
                // Derive initial state on insert so a member with an already-running
                // unpinned background job inserts directly in `job_running` (matching SQL).
                const initialJobRunning = jobs.some((c) => {
                    const cRefs = c.pinnedContext?.checkoutRefs;
                    return !Array.isArray(cRefs) || cRefs.length === 0 || cRefs.includes(ref);
                });
                const rec: ToolsSandboxWriterLeaseRecord = {
                    checkoutRef: ref,
                    holder: { ...req.holder },
                    state: initialJobRunning ? "job_running" : "active",
                    acquiredAt: now,
                    updatedAt: now,
                };
                this._leases.set(ref, rec);
                reserved.push(rec);
            }
        }
        return { ok: true, reserved };
    }

    async reserve(req: {
        checkoutRefs: readonly string[];
        holder: ToolsSandboxWriterHolder;
        allowSameMemberReuse?: boolean;
    }): Promise<ReserveToolsSandboxWritersResult> {
        return this.reserveSync(req);
    }

    /**
     * Atomic in-memory member-scoped settle matching PostgreSQL
     * `_settleMemberCheckoutWriterLeasesTx` verbatim — evaluates the canonical liveness
     * predicate synchronously from the attached journal inside the store with zero awaits.
     */
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla Holds
    async settleMemberLeases(req: {
        checkoutRefs?: readonly string[] | null;
        sandboxId: string;
        sessionId: string;
        lifetimeId: string;
        role: ToolsSandboxMemberRole;
        liveWriteCalls?: readonly ManagedToolCallRecord[];
    }): Promise<{ released: number; updated: number }> {
        const refFilter = Array.isArray(req.checkoutRefs) && req.checkoutRefs.length > 0
            ? new Set(req.checkoutRefs)
            : null;
        // Always compute live calls atomically inside the store from the attached journal
        // when present (never relying on a pre-fetched external list that could race across awaits).
        const liveCalls = this._journal
            ? this._liveMemberCallsSync(req.sandboxId, req.lifetimeId, req.role)
            : (req.liveWriteCalls ?? []).filter(isLiveMemberWriteCall);
        const now = new Date().toISOString();
        let released = 0;
        let updated = 0;

        for (const [ref, leaseRow] of [...this._leases.entries()]) {
            if (refFilter && !refFilter.has(ref)) continue;
            if ((leaseRow.holder.sandboxId ?? null) !== req.sandboxId
                || leaseRow.holder.sessionId !== req.sessionId
                || leaseRow.holder.lifetimeId !== req.lifetimeId
                || leaseRow.holder.role !== req.role) {
                continue;
            }
            if (String(leaseRow.holder.callId ?? "").startsWith("art:")) continue;

            const stillLive = liveCalls.filter((c) => {
                const cRefs = c.pinnedContext?.checkoutRefs;
                return !Array.isArray(cRefs) || cRefs.length === 0 || cRefs.includes(ref);
            });
            if (stillLive.length === 0) {
                this._leases.delete(ref);
                released += 1;
                continue;
            }
            const nextState: ToolsSandboxWriterLeaseState = stillLive.some((c) => c.status !== "pending") ? "job_running" : "active";
            if (nextState !== leaseRow.state) {
                this._leases.set(ref, {
                    ...leaseRow,
                    state: nextState,
                    updatedAt: now,
                });
                updated += 1;
            }
        }
        return { released, updated };
    }

    async transition(req: {
        checkoutRefs: readonly string[];
        holder: ToolsSandboxWriterHolder;
        state: ToolsSandboxWriterLeaseState;
    }): Promise<{ updated: number }> {
        let updated = 0;
        const now = new Date().toISOString();
        for (const ref of req.checkoutRefs) {
            const existing = this._leases.get(ref);
            if (existing && sameHolder(existing.holder, req.holder)) {
                this._leases.set(ref, {
                    ...existing,
                    state: req.state,
                    updatedAt: now,
                });
                updated += 1;
            }
        }
        return { updated };
    }

    async release(req: {
        checkoutRefs: readonly string[];
        holder: ToolsSandboxWriterHolder;
        proof: ToolsSandboxWriterReleaseProof;
    }): Promise<{ released: number }> {
        const activeOnly = req.proof === "call_exited" || req.proof === "portal_write_finished";
        let released = 0;
        for (const ref of req.checkoutRefs) {
            const existing = this._leases.get(ref);
            if (existing && sameHolder(existing.holder, req.holder)) {
                if (activeOnly && existing.state !== "active") continue;
                this._leases.delete(ref);
                released += 1;
            }
        }
        return { released };
    }

    async list(filter?: readonly string[] | ToolsSandboxWriterLeaseListFilter): Promise<readonly ToolsSandboxWriterLeaseRecord[]> {
        if (!filter) return [...this._leases.values()];
        if (Array.isArray(filter)) {
            const set = new Set(filter);
            return [...this._leases.values()].filter((r) => set.has(r.checkoutRef));
        }
        const f = filter as ToolsSandboxWriterLeaseListFilter;
        const refSet = f.checkoutRefs && f.checkoutRefs.length > 0 ? new Set(f.checkoutRefs) : null;
        return [...this._leases.values()].filter((r) => {
            if (refSet && !refSet.has(r.checkoutRef)) return false;
            if (f.sandboxId && r.holder.sandboxId !== f.sandboxId) return false;
            if (f.lifetimeId && r.holder.lifetimeId !== f.lifetimeId) return false;
            return true;
        });
    }
}

/**
 * In-memory CheckoutWriterLeaseStore for unit tests ONLY (no cross-process exclusion).
 * Mirrors the durable CMS invariants:
 * - Atomic multi-key reservation in code-unit lexical order (no partial locks on conflict)
 * - Refuses same-callId re-entry from a different execution holderId
 * - Never expires a reservation due to elapsed time or lost connection
 * - Only the owning holder may transition or release its reservation
 */
export class InMemoryCheckoutWriterLeaseStore implements CheckoutWriterLeaseStore {
    private readonly leases = new Map<string, CheckoutWriterLeaseRecord>();
    private readonly now: () => string;

    constructor(opts: { now?: () => string } = {}) {
        this.now = opts.now ?? (() => new Date().toISOString());
    }

    async reserve(req: ReserveCheckoutWritersRequest): Promise<ReserveCheckoutWritersResult> {
        const refs = sortLexicalUnique(req.checkoutRefs);
        if (refs.length === 0) return { ok: true, leases: [] };

        const holderId = req.holder.holderId ?? `${req.holder.role}:${req.holder.sessionId}`;
        const normalizedKey: CheckoutWriterHolderKey = {
            ...req.holder,
            holderId,
        };

        const conflicts: CheckoutWriterLeaseRecord[] = [];
        for (const ref of refs) {
            const existing = this.leases.get(ref);
            if (existing && !sameLeaseHolder(existing, normalizedKey)) {
                conflicts.push(cloneLease(existing));
            }
        }
        if (conflicts.length > 0) {
            return {
                ok: false,
                code: "WORKSPACE_BUSY",
                retryable: true,
                message: `Checkout ${conflicts.map((c) => `"${c.checkoutRef}"`).join(", ")} is in use: another command or save can still write to it.`,
                conflicts,
            };
        }

        const ts = this.now();
        const acquired: CheckoutWriterLeaseRecord[] = [];
        for (const ref of refs) {
            const existing = this.leases.get(ref);
            if (existing) {
                acquired.push(cloneLease(existing));
            } else {
                const created: CheckoutWriterLeaseRecord = {
                    checkoutRef: ref,
                    sandboxId: req.holder.sandboxId ?? null,
                    sessionId: req.holder.sessionId,
                    lifetimeId: req.holder.lifetimeId,
                    role: req.holder.role,
                    holderId,
                    callId: req.holder.callId,
                    allocationId: req.holder.allocationId ?? null,
                    startId: req.holder.startId ?? null,
                    leaseEpoch: req.holder.leaseEpoch ?? 1,
                    leaseState: "active",
                    acquiredAt: ts,
                    updatedAt: ts,
                };
                this.leases.set(ref, created);
                acquired.push(cloneLease(created));
            }
        }
        return { ok: true, leases: acquired };
    }

    async transition(req: TransitionCheckoutWritersRequest): Promise<{ updated: number }> {
        if (req.leaseState !== "active" && req.leaseState !== "job_running") {
            throw invalidWorkspaceInput(`Invalid checkout writer leaseState "${String(req.leaseState)}".`);
        }
        const targets = req.checkoutRefs && req.checkoutRefs.length > 0
            ? sortLexicalUnique(req.checkoutRefs)
            : [...this.leases.keys()];
        const ts = this.now();
        let updated = 0;
        for (const ref of targets) {
            const existing = this.leases.get(ref);
            if (existing && sameLeaseHolder(existing, req.holder)) {
                existing.leaseState = req.leaseState;
                existing.updatedAt = ts;
                updated += 1;
            }
        }
        return { updated };
    }

    async release(req: ReleaseCheckoutWritersRequest): Promise<{ released: number }> {
        if (!ALLOWED_RELEASE_PROOFS.has(req.proof)) {
            throw invalidWorkspaceInput(`Unsupported checkout writer lease release proof "${String(req.proof)}".`);
        }
        const activeOnly = req.proof === "call_exited" || req.proof === "portal_write_finished";
        const targets = req.checkoutRefs && req.checkoutRefs.length > 0
            ? sortLexicalUnique(req.checkoutRefs)
            : [...this.leases.keys()];
        let released = 0;
        for (const ref of targets) {
            const existing = this.leases.get(ref);
            if (!existing || !sameLeaseHolder(existing, req.holder)) continue;
            if (activeOnly && existing.leaseState !== "active") continue;
            this.leases.delete(ref);
            released += 1;
        }
        return { released };
    }

    async list(checkoutRefs?: readonly string[]): Promise<readonly CheckoutWriterLeaseRecord[]> {
        if (!checkoutRefs || checkoutRefs.length === 0) {
            return sortLexicalUnique([...this.leases.keys()]).map((ref) => cloneLease(this.leases.get(ref)!));
        }
        const out: CheckoutWriterLeaseRecord[] = [];
        for (const ref of sortLexicalUnique(checkoutRefs)) {
            const existing = this.leases.get(ref);
            if (existing) out.push(cloneLease(existing));
        }
        return out;
    }
}

/** The three stores of one test, connected: a call and its locks are one step, as one transaction of the database. */
export function createInMemoryToolsSandboxStores(): {
    authority: InMemoryToolsSandboxAuthorityStore;
    journal: InMemoryManagedToolCallJournalStore;
    writerLeases: InMemoryToolsSandboxWriterLeaseStore;
} {
    const journal = new InMemoryManagedToolCallJournalStore();
    const writerLeases = new InMemoryToolsSandboxWriterLeaseStore({ journal });
    const authority = new InMemoryToolsSandboxAuthorityStore();
    authority.attachStores({ journal, writerLeases });
    return { authority, journal, writerLeases };
}
