/**
 * Test-only in-memory ToolsSandboxManagementStore fixture for pure unit tests
 * that do not spin up PostgreSQL. Never exported from pilotswarm-sdk (M1).
 */
import crypto from "node:crypto";
import {
    ToolsSandboxError,
    ToolsSandboxProviderError,
    formatToolsSandboxOwnerId,
    resolveToolsSandboxSelection,
    validateToolsSandboxSelection,
} from "../../dist/index.js";
import { applyToolsSandboxFlag } from "../../dist/tools-sandbox.js";

export class InMemoryToolsSandboxManagementStore {
    constructor() {
        /** Every person's "Tool sandboxes" flag. A test of the opt-in sets it to false, or null for "not readable". */
        this.toolsSandboxEnabled = true;
        /** sandboxId -> the calls that a stop would end. */
        this.openCalls = new Map();
        this._sandboxes = new Map();
        this._receipts = new Map();
        this._bindings = new Map();
        this._cleanup = [];
        this._defaults = new Map();
        this._busy = new Map();
    }

    _ownerId(owner) {
        return formatToolsSandboxOwnerId(owner);
    }

    _receiptKey(ownerId, requestKey) {
        return `${ownerId}\u0000${requestKey}`;
    }

    _busyKey(sandboxId, sessionId) {
        return `${sandboxId}\u0000${sessionId}`;
    }

    setMemberBusyForTest(sandboxId, sessionId, busy) {
        const activeCalls = Math.max(0, Math.floor(busy.activeCalls ?? 0));
        const writerLeases = Math.max(0, Math.floor(busy.writerLeases ?? 0));
        if (activeCalls === 0 && writerLeases === 0) {
            this._busy.delete(this._busyKey(sandboxId, sessionId));
        } else {
            this._busy.set(this._busyKey(sandboxId, sessionId), { activeCalls, writerLeases });
        }
    }

    listCleanupScopesForTest(sandboxId) {
        return this._cleanup.filter((c) => c.sandboxId === sandboxId && c.status !== "completed").map((c) => c.scope);
    }

    async reserveSharedToolsSandbox(req) {
        const ownerId = this._ownerId(req.owner);
        const rKey = this._receiptKey(ownerId, req.requestKey);
        const existingReceipt = this._receipts.get(rKey);
        if (existingReceipt) {
            if (existingReceipt.inputHash !== req.inputHash) {
                throw new ToolsSandboxError({
                    code: "IDEMPOTENCY_CONFLICT",
                    retryable: false,
                    message: `Idempotency key "${req.requestKey}" was already used with different inputs.`,
                });
            }
            const existingSandbox = this._sandboxes.get(existingReceipt.sandboxId);
            if (!existingSandbox) {
                throw new ToolsSandboxError({
                    code: "SANDBOX_BINDING_MISSING",
                    retryable: false,
                    message: "Creation receipt references a missing sandbox record.",
                });
            }
            return { replayed: true, sandbox: { ...existingSandbox } };
        }

        for (const sb of this._sandboxes.values()) {
            if (sb.ownerId === ownerId && sb.lifetime === "shared" && sb.name === req.name && sb.computeState !== "deleted") {
                throw new ToolsSandboxError({
                    code: "NAME_IN_USE",
                    retryable: false,
                    message: `A sandbox named "${req.name}" already exists.`,
                });
            }
        }

        const now = new Date().toISOString();
        const sandboxId = `sbx-${crypto.randomUUID().slice(0, 12)}`;
        const record = {
            sandboxId,
            ownerId,
            ownerDisplayName: req.owner.displayName ?? null,
            lifetime: "shared",
            name: req.name,
            providerId: req.providerId,
            profileId: req.profileId,
            profileRevision: req.profileRevision,
            workspaceRef: null,
            workspaceRevision: null,
            workspaceSpec: req.workspaceSpec,
            workspaceSummary: null,
            computeState: "preparing",
            allocationId: null,
            version: 1,
            retiredAt: null,
            createdAt: now,
            updatedAt: now,
            deletedAt: null,
        };
        this._sandboxes.set(sandboxId, record);
        this._receipts.set(rKey, { inputHash: req.inputHash, sandboxId });
        return { replayed: false, sandbox: { ...record } };
    }

    async completeSharedToolsSandboxRetention(req) {
        const record = this._sandboxes.get(req.sandboxId);
        if (!record) {
            throw Object.assign(new Error("Sandbox not found."), { code: "NOT_FOUND", status: 404 });
        }
        record.workspaceRef = req.workspaceRef;
        record.workspaceRevision = req.workspaceRevision;
        record.workspaceSummary = req.workspaceSummary ?? null;
        record.computeState = "stopped";
        record.version += 1;
        record.updatedAt = new Date().toISOString();
        return { ...record };
    }

    async abortSharedToolsSandboxPreparation(req) {
        const record = this._sandboxes.get(req.sandboxId);
        if (!record || record.computeState !== "preparing") return;
        record.computeState = "deleted";
        record.deletedAt = new Date().toISOString();
        record.updatedAt = record.deletedAt;
        record.version += 1;
    }

    async listToolsSandboxes(req) {
        const out = [];
        for (const sb of this._sandboxes.values()) {
            if (sb.ownerId !== req.ownerId || sb.lifetime !== "shared") continue;
            if (!req.includeDeleted && sb.computeState === "deleted") continue;
            const members = await this.listToolsSandboxMembers(sb.sandboxId);
            const cleanup = await this.listToolsSandboxCleanup(sb.sandboxId);
            out.push({
                ...sb,
                boundSessionCount: members.filter((m) => m.membershipState === "active" || m.membershipState === "detaching").length,
                pendingCleanupCount: cleanup.length,
            });
        }
        return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    }

    async getToolsSandbox(sandboxId) {
        const record = this._sandboxes.get(sandboxId);
        return record ? { ...record } : null;
    }

    async listToolsSandboxMembers(sandboxId) {
        const out = [];
        for (const b of this._bindings.values()) {
            if (b.sandboxId !== sandboxId) continue;
            const busy = this._busy.get(this._busyKey(sandboxId, b.sessionId));
            out.push({
                ...b,
                activeCallCount: busy?.activeCalls ?? 0,
                hasWriterLease: (busy?.writerLeases ?? 0) > 0,
            });
        }
        return out;
    }

    async listToolsSandboxOpenCalls(sandboxId) {
        return this.openCalls.get(sandboxId) ?? [];
    }

    async listToolsSandboxCleanup(sandboxId) {
        return this._cleanup.filter((c) => c.sandboxId === sandboxId && c.status !== "completed").map((c) => ({ ...c }));
    }

    async detachToolsSandboxSession(req) {
        const sandbox = this._sandboxes.get(req.sandboxId);
        if (!sandbox || sandbox.ownerId !== req.ownerId || sandbox.lifetime !== "shared") {
            throw Object.assign(new Error("Sandbox not found."), { code: "NOT_FOUND", status: 404 });
        }
        if (sandbox.version !== req.expectedVersion) {
            throw new ToolsSandboxError({
                code: "VERSION_CONFLICT",
                retryable: false,
                message: `Expected sandbox version ${req.expectedVersion}, current version is ${sandbox.version}.`,
            });
        }
        const binding = this._bindings.get(req.sessionId);
        if (!binding || binding.sandboxId !== req.sandboxId) {
            throw new ToolsSandboxError({
                code: "SANDBOX_DETACHED",
                retryable: false,
                message: "Session is not bound to this sandbox.",
            });
        }
        if (binding.membershipState === "detached" || binding.membershipState === "revoked") {
            return { sandbox: { ...sandbox }, binding: { ...binding } };
        }
        const busy = this._busy.get(this._busyKey(req.sandboxId, req.sessionId));
        if (busy && (busy.activeCalls > 0 || busy.writerLeases > 0)) {
            throw new ToolsSandboxError({
                code: "WORKSPACE_BUSY",
                retryable: true,
                message: "Cannot detach session while managed calls or checkout writer leases remain active.",
            });
        }

        if (binding.acquireAttempted) {
            binding.membershipState = "detaching";
            this._cleanup.push({
                scope: "session",
                sandboxId: req.sandboxId,
                sessionId: req.sessionId,
                lifetimeId: binding.lifetimeId,
                status: "pending",
            });
        } else {
            binding.membershipState = "detached";
        }
        binding.revocationReason = "detached";
        sandbox.version += 1;
        sandbox.updatedAt = new Date().toISOString();
        return { sandbox: { ...sandbox }, binding: { ...binding } };
    }

    async deleteToolsSandbox(req) {
        const sandbox = this._sandboxes.get(req.sandboxId);
        if (!sandbox || sandbox.ownerId !== req.ownerId || sandbox.lifetime !== "shared") {
            throw Object.assign(new Error("Sandbox not found."), { code: "NOT_FOUND", status: 404 });
        }
        if (sandbox.version !== req.expectedVersion) {
            throw new ToolsSandboxError({
                code: "VERSION_CONFLICT",
                retryable: false,
                message: `Expected sandbox version ${req.expectedVersion}, current version is ${sandbox.version}.`,
            });
        }
        const activeMembers = [...this._bindings.values()].filter(
            (b) => b.sandboxId === req.sandboxId && (b.membershipState === "active" || b.membershipState === "detaching"),
        );
        if (activeMembers.length > 0) {
            throw new ToolsSandboxError({
                code: "SANDBOX_IN_USE",
                retryable: false,
                message: `Cannot delete sandbox while ${activeMembers.length} bound or detaching session(s) remain.`,
                details: { boundCount: activeMembers.length },
            });
        }

        let cleanupPending = false;
        if (sandbox.allocationId) {
            this._cleanup.push({
                scope: "resource",
                sandboxId: sandbox.sandboxId,
                allocationId: sandbox.allocationId,
                status: "pending",
            });
            cleanupPending = true;
        } else if (sandbox.workspaceRef) {
            this._cleanup.push({
                scope: "workspace",
                sandboxId: sandbox.sandboxId,
                status: "pending",
            });
            cleanupPending = true;
        }
        sandbox.computeState = cleanupPending ? "deleting" : "deleted";
        sandbox.deletedAt = cleanupPending ? null : new Date().toISOString();
        sandbox.version += 1;
        sandbox.updatedAt = new Date().toISOString();
        return { sandbox: { ...sandbox }, cleanupPending };
    }

    async retireToolsSandbox(req) {
        const sandbox = this._sandboxes.get(req.sandboxId);
        if (!sandbox) {
            throw Object.assign(new Error("Sandbox not found."), { code: "NOT_FOUND", status: 404 });
        }
        if (sandbox.lifetime !== "shared") {
            throw new ToolsSandboxError({
                code: "INVALID_INPUT",
                retryable: false,
                message: "Only named shared sandboxes can be retired; delete the owning session for dedicated sandboxes.",
            });
        }
        if (sandbox.version !== req.expectedVersion) {
            throw new ToolsSandboxError({
                code: "VERSION_CONFLICT",
                retryable: false,
                message: `Expected sandbox version ${req.expectedVersion}, current version is ${sandbox.version}.`,
            });
        }

        const affected = [];
        for (const b of this._bindings.values()) {
            if (b.sandboxId !== req.sandboxId) continue;
            if (b.membershipState === "active" || b.membershipState === "detaching") {
                if (b.acquireAttempted) {
                    b.membershipState = "detaching";
                    this._cleanup.push({
                        scope: "session",
                        sandboxId: req.sandboxId,
                        sessionId: b.sessionId,
                        lifetimeId: b.lifetimeId,
                        status: "pending",
                    });
                } else {
                    b.membershipState = "revoked";
                }
                b.revocationReason = "retired";
                affected.push({ ...b });
            }
        }

        if (sandbox.allocationId) {
            this._cleanup.push({
                scope: "resource",
                sandboxId: sandbox.sandboxId,
                allocationId: sandbox.allocationId,
                status: "pending",
            });
        }
        const now = new Date().toISOString();
        sandbox.retiredAt = now;
        sandbox.computeState = sandbox.allocationId ? "deleting" : "deleted";
        if (!sandbox.allocationId) sandbox.deletedAt = now;
        sandbox.version += 1;
        sandbox.updatedAt = now;
        return { sandbox: { ...sandbox }, affectedSessions: affected };
    }

    async getToolsSandboxDefault(req) {
        const key = req.scope === "deployment" ? "deployment:*" : `user:${req.ownerId ?? ""}`;
        const found = this._defaults.get(key);
        return found ? { ...found } : null;
    }

    async setToolsSandboxDefault(req) {
        if (req.scope === "deployment") {
            if (!req.selection) {
                throw new ToolsSandboxError({
                    code: "INVALID_INPUT",
                    retryable: false,
                    message: "Deployment default selection cannot be null; use { kind: \"null\" } for Worker.",
                });
            }
            const validated = validateToolsSandboxSelection(req.selection);
            if (validated.kind === "shared") {
                throw new ToolsSandboxError({
                    code: "INVALID_INPUT",
                    retryable: false,
                    message: "Deployment default toolsSandbox cannot select a user's shared sandbox.",
                });
            }
            this._defaults.set("deployment:*", validated);
            return;
        }
        const key = `user:${req.ownerId ?? ""}`;
        if (req.selection === null) {
            this._defaults.delete(key);
            return;
        }
        this._defaults.set(key, validateToolsSandboxSelection(req.selection));
    }

    async resolveEffectiveToolsSandboxSelection(req) {
        const deploymentDefault = this._defaults.get("deployment:*");
        const userDefault = this._defaults.get(`user:${req.ownerId}`);
        const selection = resolveToolsSandboxSelection({
            explicit: req.explicit,
            userDefault,
            deploymentDefault,
        });
        return applyToolsSandboxFlag(selection, this.toolsSandboxEnabled, req.explicit !== undefined);
    }

    async isToolsSandboxEnabled() {
        return this.toolsSandboxEnabled;
    }

    async getSessionSandboxBinding(sessionId) {
        const b = this._bindings.get(sessionId);
        return b ? { ...b } : null;
    }

    async requireSessionSandboxBinding(sessionId) {
        const b = this._bindings.get(sessionId);
        if (!b) {
            throw new ToolsSandboxError({
                code: "SANDBOX_BINDING_MISSING",
                retryable: false,
                message: `Session "${sessionId}" is missing its durable sandbox binding.`,
            });
        }
        return { ...b };
    }

    async hasSessionRow(sessionId) {
        return this._bindings.has(sessionId);
    }

    async getToolsSandboxCreationReceipt(ownerId, requestKey) {
        const key = `${ownerId}\u0000${requestKey}`;
        const receipt = this._receipts.get(key);
        if (!receipt) return null;
        const sb = this._sandboxes.get(receipt.sandboxId);
        if (!sb) return null;
        return { inputHash: receipt.inputHash, sandbox: { ...sb } };
    }

    async getSessionOwner(sessionId) {
        const b = this._bindings.get(sessionId);
        return b?._owner ?? null;
    }

    async bindSessionSandbox(req) {
        const ownerId = this._ownerId(req.owner);
        const existing = this._bindings.get(req.sessionId);
        if (existing && (existing.membershipState === "detached" || existing.membershipState === "revoked")) {
            throw new ToolsSandboxError({
                code: "SANDBOX_DETACHED",
                retryable: false,
                message: "A detached session cannot be rebound to Worker or another sandbox.",
            });
        }

        const lifetimeId = `lt-${crypto.randomUUID().slice(0, 12)}`;
        if (req.selection.kind === "null") {
            const binding = {
                sessionId: req.sessionId,
                lifetimeId,
                kind: "null",
                sandboxId: null,
                membershipState: "active",
                acquireAttempted: false,
                revocationReason: null,
                _owner: { ...req.owner },
            };
            this._bindings.set(req.sessionId, binding);
            return { binding: { ...binding }, sandbox: null };
        }

        if (req.selection.kind === "dedicated") {
            if (!req.resolvedProfile) {
                throw new ToolsSandboxProviderError({
                    code: "PROFILE_UNAVAILABLE",
                    retryable: false,
                    message: `ToolsSandbox profile "${req.selection.profileId}" is unavailable.`,
                });
            }
            const now = new Date().toISOString();
            const sandboxId = `sbx-ded-${crypto.randomUUID().slice(0, 12)}`;
            const sandbox = {
                sandboxId,
                ownerId,
                ownerDisplayName: req.owner.displayName ?? null,
                lifetime: "dedicated",
                name: null,
                providerId: req.resolvedProfile.providerId,
                profileId: req.resolvedProfile.profileId,
                profileRevision: req.resolvedProfile.profileRevision,
                workspaceRef: null,
                workspaceRevision: null,
                workspaceSpec: req.workspaceSpec ?? null,
                workspaceSummary: null,
                computeState: "stopped",
                allocationId: null,
                version: 1,
                retiredAt: null,
                createdAt: now,
                updatedAt: now,
                deletedAt: null,
            };
            const binding = {
                sessionId: req.sessionId,
                lifetimeId,
                kind: "dedicated",
                sandboxId,
                membershipState: "active",
                acquireAttempted: false,
                revocationReason: null,
                _owner: { ...req.owner },
            };
            this._sandboxes.set(sandboxId, sandbox);
            this._bindings.set(req.sessionId, binding);
            return { binding: { ...binding }, sandbox: { ...sandbox } };
        }

        const shared = this._sandboxes.get(req.selection.sandboxId);
        if (!shared || shared.lifetime !== "shared" || shared.ownerId !== ownerId) {
            throw Object.assign(new Error("Sandbox not found."), { code: "NOT_FOUND", status: 404 });
        }
        if (shared.computeState === "preparing") {
            throw new ToolsSandboxError({
                code: "SANDBOX_BUSY",
                retryable: true,
                message: `Sandbox "${shared.sandboxId}" is still preparing its workspace.`,
            });
        }
        if (shared.computeState !== "stopped" && shared.computeState !== "running") {
            throw new ToolsSandboxError({
                code: "SANDBOX_DETACHED",
                retryable: false,
                message: `Named sandbox "${shared.sandboxId}" is in state "${shared.computeState}" and cannot accept new sessions.`,
            });
        }
        if (req.workspaceSpec && shared.workspaceSpec) {
            if (req.workspaceSpec.root !== shared.workspaceSpec.root
                || (req.workspaceSpec.folder ?? "") !== (shared.workspaceSpec.folder ?? "")) {
                throw new ToolsSandboxError({
                    code: "WORKSPACE_MISMATCH",
                    retryable: false,
                    message: "Requested workspace does not match the named sandbox's retained checkout.",
                });
            }
        }
        const binding = {
            sessionId: req.sessionId,
            lifetimeId,
            kind: "shared",
            sandboxId: shared.sandboxId,
            membershipState: "active",
            acquireAttempted: false,
            revocationReason: null,
            _owner: { ...req.owner },
        };
        shared.version += 1;
        shared.updatedAt = new Date().toISOString();
        this._bindings.set(req.sessionId, binding);
        return { binding: { ...binding }, sandbox: { ...shared } };
    }

    async markSessionDeleted(sessionId) {
        const binding = this._bindings.get(sessionId);
        if (!binding) return null;
        const snapshot = { ...binding };
        if (binding.membershipState === "active") {
            binding.membershipState = binding.acquireAttempted ? "detaching" : "revoked";
            binding.revocationReason = "deleted";
            if (binding.kind === "dedicated" && binding.sandboxId) {
                const sb = this._sandboxes.get(binding.sandboxId);
                if (sb) {
                    sb.computeState = sb.allocationId ? "deleting" : "deleted";
                    sb.deletedAt = sb.allocationId ? null : new Date().toISOString();
                    sb.version += 1;
                }
            }
        }
        return snapshot;
    }
}
