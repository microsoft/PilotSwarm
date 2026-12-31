/**
 * Portal `control` channel over ToolsSandboxManaged for workspace Git,
 * declared canvas commands, and coordinated portal/canvas file operations.
 *
 * Uses `role: "control"` with an independent `control_lease_epoch`, so worker
 * moves (which advance only `agent_lease_epoch`) never interrupt an active
 * portal Git or canvas command, while unrestricted agent shells still compete
 * for the same `checkoutRef` via `checkout_writer_leases` (`WORKSPACE_BUSY`).
 *
 * Guarantees:
 * - Deterministic client-operationId call IDs (`ctrl:<subCommandOrdinal>:<sha256>`) from a
 *   canonical input tuple with a 160-bit hash prefix; no random or timestamp parts.
 * - Control-role reconciliation mirroring the `agent` role.
 * - Read-only Git classification (no checkout writer lease for reads).
 * - Per-process single-flight acquire + cross-process owner fence so multiple
 *   portal replicas never steal `control_lease_epoch` mid-operation.
 * - Checkout writer planning & fail-closed guards on portal/canvas writes.
 * - No host `cwd` or owner email/sign-in name sent to a managed sandbox.
 */
import crypto from "node:crypto";
import {
    ToolsSandboxError,
    ToolsSandboxProviderError,
    assertSandboxedSessionHost,
    canonicalizeJsonRfc8785,
    isValidToolsSandboxIdentifier,
    type ToolsSandboxCatalog,
    type ToolsSandboxExecutionClass,
    type ToolsSandboxManagedHandle,
    type ToolsSandboxMemberRole,
    type ToolsSandboxWorkspace,
} from "./tools-sandbox.js";
import type { ToolsSandboxProviderRegistry, ToolsSandboxProviderRegistryView } from "./null-tools-sandbox.js";
import {
    ToolsSandboxDispatcher,
    type ManagedToolCallJournalStore,
    type ReconcileOutstandingCallsResult,
    type ToolsSandboxAuthorityStore,
    type ToolsSandboxWriterLeaseState,
    type ToolsSandboxWriterLeaseStore,
} from "./tools-sandbox-journal.js";
import {
    hasPositiveNoMutationProof,
    resolveCheckoutWriterPlan,
    runCoordinatedCanvasFileCall,
    runCoordinatedPortalFileCall,
    type CheckoutWriterLeaseRecord,
    type CheckoutWriterLeaseStore,
    type CheckoutWriterOperation,
} from "./tools-sandbox-workspace.js";
import {
    DEFAULT_WORKSPACE_FILE_TIMEOUT_MS, SANDBOX_FILE_CALL_LIMITS,
    checkWorkspaceFilePath,
    runWorkspaceFileCall,
    type WorkspaceFileCall,
    type WorkspaceFilesConfig,
} from "./workspace-files.js";
import type { CanvasCommandResult } from "./canvas-workspace.js";
import { CONTROL_COMMAND_DEADLINE_MARGIN_MS } from "./tools-sandbox-call-end.js";

const SYNTHETIC_WORKSPACE_EMAIL = "workspace@pilotswarm.invalid";

/**
 * Control-channel deadline constants.
 *
 * Effective SDK command deadlines (`timeoutSeconds * 1000 + CONTROL_COMMAND_DEADLINE_MARGIN_MS`):
 *   - Managed Git read:  15 s + 15 s = 30 s
 *   - Managed Git write: 60 s + 15 s = 75 s
 *   - Declared canvas command (default 20 s): 20 s + 15 s = 35 s (up to 60 s + 15 s = 75 s)
 *
 * On an unresponsive pod a managed write asks once more after its deadline, for up to 10 s (`_askUntilAnswered`). Without an answer
 * its row stays pending, and the Cleanup run asks again:
 *   - Managed Git write: 75 s + 10 s = 85 s
 *   - Declared canvas command (default 20 s): 35 s + 10 s = 45 s (up to 85 s at 60 s timeout)
 */
export { CONTROL_COMMAND_DEADLINE_MARGIN_MS };
/** Default executor timeout (seconds) for managed portal Git reads (`status`, `log`, `show`, `file`, `compare`). */
export const CONTROL_GIT_READ_TIMEOUT_SECONDS = 15;
/** Default executor timeout (seconds) for managed portal Git writes (`checkout`, `restore`). */
export const CONTROL_GIT_WRITE_TIMEOUT_SECONDS = 60;
/** Default executor timeout (seconds) for declared canvas commands when `timeoutSeconds` is omitted. */
export const CONTROL_CANVAS_COMMAND_DEFAULT_TIMEOUT_SECONDS = 20;
/** Fallback SDK deadline for `runCommand` when no `timeoutSeconds` or explicit `deadlineMs` is provided. */
export const CONTROL_COMMAND_DEFAULT_DEADLINE_MS =
    CONTROL_CANVAS_COMMAND_DEFAULT_TIMEOUT_SECONDS * 1000 + CONTROL_COMMAND_DEADLINE_MARGIN_MS;
/** Default SDK deadline for `runPortalFileCall` (portal and canvas managed file operations). */
export const CONTROL_FILE_CALL_DEADLINE_MS =
    DEFAULT_WORKSPACE_FILE_TIMEOUT_MS + CONTROL_COMMAND_DEADLINE_MARGIN_MS;
function makeControlAbortError(operation: string, signal: AbortSignal | undefined): ToolsSandboxProviderError {
    const reasonText = signal?.reason instanceof Error && signal.reason.message
        ? `: ${signal.reason.message}`
        : (typeof signal?.reason === "string" && signal.reason.trim().length > 0 ? `: ${signal.reason.trim()}` : ".");
    return new ToolsSandboxProviderError({
        code: "PROVIDER_UNAVAILABLE",
        retryable: true,
        message: `Control channel ${operation} timed out or was aborted${reasonText}`,
    });
}

function combineDeadlineSignal(
    callerSignal: AbortSignal | undefined,
    deadlineMs: number,
): { readonly signal: AbortSignal; readonly cleanup: () => void } {
    const controller = new AbortController();
    const onCallerAbort = () => {
        if (!controller.signal.aborted) {
            controller.abort(callerSignal?.reason ?? new Error("Request aborted by caller."));
        }
    };
    if (callerSignal?.aborted) {
        onCallerAbort();
        return { signal: controller.signal, cleanup: () => {} };
    }
    const ms = Math.max(1, Math.ceil(deadlineMs));
    const timer = setTimeout(() => {
        if (!controller.signal.aborted) {
            controller.abort(new Error(`Control channel operation exceeded deadline (${ms} ms).`));
        }
    }, ms);
    timer.unref?.();
    if (callerSignal) {
        callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }
    return {
        signal: controller.signal,
        cleanup: () => {
            clearTimeout(timer);
            if (callerSignal) {
                callerSignal.removeEventListener("abort", onCallerAbort);
            }
        },
    };
}

function raceWithAbortSignal<T>(
    operation: () => Promise<T>,
    signal: AbortSignal | undefined,
    makeAbortError: () => Error,
): Promise<T> {
    if (!signal) {
        return Promise.resolve().then(operation);
    }
    if (signal.aborted) {
        return Promise.reject(makeAbortError());
    }
    return new Promise<T>((resolve, reject) => {
        let settled = false;
        const onAbort = () => {
            if (settled) return;
            settled = true;
            reject(makeAbortError());
        };
        signal.addEventListener("abort", onAbort, { once: true });
        Promise.resolve()
            .then(operation)
            .then(
                (val) => {
                    signal.removeEventListener("abort", onAbort);
                    if (settled) return;
                    settled = true;
                    resolve(val);
                },
                (err) => {
                    signal.removeEventListener("abort", onAbort);
                    if (settled) return;
                    settled = true;
                    reject(err);
                },
            );
    });
}

function wrapControlHandleWithSignalAbort(handle: ToolsSandboxManagedHandle): ToolsSandboxManagedHandle {
    const raw = handle.sandbox;
    return {
        ...handle,
        sandbox: {
            invoke(call, signal) {
                return raceWithAbortSignal(
                    () => raw.invoke(call, signal),
                    signal,
                    () => makeControlAbortError("invoke", signal),
                );
            },
            lookup(ref, signal) {
                return raceWithAbortSignal(
                    () => raw.lookup(ref, signal),
                    signal,
                    () => makeControlAbortError("lookup", signal),
                );
            },
            cancel(ref, signal) {
                return raceWithAbortSignal(
                    () => raw.cancel(ref, signal),
                    signal,
                    () => makeControlAbortError("cancel", signal),
                );
            },
            readOutput(outputHandle, offset, limit, signal) {
                return raceWithAbortSignal(
                    () => raw.readOutput(outputHandle, offset, limit, signal),
                    signal,
                    () => makeControlAbortError("readOutput", signal),
                );
            },
        },
    };
}

function wrapProvidersWithSignalAbort(
    providers: ToolsSandboxProviderRegistry | ToolsSandboxProviderRegistryView,
): ToolsSandboxProviderRegistryView {
    return {
        get isRegistrationClosed() {
            return providers.isRegistrationClosed;
        },
        get: (providerId) => providers.get(providerId),
        listProviders: () => providers.listProviders(),
        listProfiles: () => providers.listProfiles(),
        resolveProfile: (profileId) => providers.resolveProfile(profileId),
        async acquire(req) {
            const acquired = await raceWithAbortSignal(
                () => providers.acquire(req),
                req.signal,
                () => makeControlAbortError("acquire", req.signal),
            );
            return wrapControlHandleWithSignalAbort(acquired);
        },
    };
}

const READ_ONLY_FILE_OPS = new Set<string>(["list", "stat", "read", "zip", "find"]);

const READ_ONLY_GIT_WHAT = new Set<string>(["status", "log", "show", "file", "compare"]);
const WRITE_GIT_WHAT = new Set<string>(["checkout", "restore"]);
const READ_ONLY_GIT_SUBCOMMANDS = new Set<string>([
    "status",
    "diff",
    "diff-tree",
    "log",
    "show",
    "cat-file",
    "rev-parse",
    "symbolic-ref",
    "merge-base",
    "check-ref-format",
    "ls-files",
    "ls-tree",
    "describe",
    "shortlog",
    "blame",
]);

/**
 * Deterministic portal control call ID, derived from the canonical input tuple:
 * `ctrl:<subCommandOrdinal>:<sha256(canonicalizeJsonRfc8785(['control', operationId, subCommandOrdinal])).slice(0, 40)>`
 *
 * The hash part is a 160-bit prefix (40 hex digits) of SHA-256. The operationId is never sanitized
 * or truncated first, and the ID never uses Date.now() or Math.random().
 */
export function derivePortalControlCallId(operationId: string, subCommandOrdinal = 0): string {
    if (typeof operationId !== "string" || operationId.trim().length === 0) {
        throw new ToolsSandboxError({
            code: "INVALID_INPUT",
            retryable: false,
            message: "Portal control commands require a non-empty client-supplied operationId.",
        });
    }
    if (!Number.isInteger(subCommandOrdinal) || subCommandOrdinal < 0) {
        throw new ToolsSandboxError({
            code: "INVALID_INPUT",
            retryable: false,
            message: `Portal control subCommandOrdinal must be a non-negative integer; received ${String(subCommandOrdinal)}.`,
        });
    }
    const digest = crypto
        .createHash("sha256")
        .update(canonicalizeJsonRfc8785(["control", operationId, subCommandOrdinal]), "utf8")
        .digest("hex")
        .slice(0, 40);
    return `ctrl:${subCommandOrdinal}:${digest}`;
}

/**
 * Portal sourceCallId encoder: returns the operationId verbatim when it matches the ToolsSandbox
 * identifier grammar; otherwise returns `'h:' + sha256(raw).slice(0, 40)`, a 160-bit hash prefix.
 * Verbatim and encoded IDs share one namespace; the encoding is deterministic, not collision-free.
 */
export function encodePortalSourceCallId(operationId: string): string {
    if (typeof operationId !== "string" || operationId.trim().length === 0) {
        throw new ToolsSandboxError({
            code: "INVALID_INPUT",
            retryable: false,
            message: "Portal control sourceCallId (operationId) must be a non-empty string.",
        });
    }
    if (isValidToolsSandboxIdentifier(operationId)) {
        return operationId;
    }
    const digest = crypto.createHash("sha256").update(operationId, "utf8").digest("hex").slice(0, 40);
    return `h:${digest}`;
}

/**
 * Classify a portal Workspace Git operation as `"read"` or `"write"`.
 * Pure read-only Git queries take NO checkout writer lease; mutating or
 * unrecognized Git invocations fail closed to `"write"`.
 */
export function classifyWorkspaceGitExecution(
    what?: unknown,
    args?: readonly string[],
): ToolsSandboxExecutionClass {
    if (typeof what === "string" && what.length > 0) {
        if (WRITE_GIT_WHAT.has(what)) return "write";
        if (READ_ONLY_GIT_WHAT.has(what)) {
            if (!args || args.length === 0) return "read";
            // Still verify args do not contain an unexpected mutating subcommand.
            return classifyGitArgs(args);
        }
        return "write";
    }
    if (Array.isArray(args) && args.length > 0) {
        return classifyGitArgs(args);
    }
    return "write";
}

function classifyGitArgs(args: readonly string[]): ToolsSandboxExecutionClass {
    let idx = 0;
    while (idx < args.length) {
        const token = String(args[idx] ?? "");
        if (token === "--no-pager" || token === "--literal-pathspecs" || token === "--no-optional-locks") {
            idx += 1;
            continue;
        }
        if (token.startsWith("-")) {
            // Unrecognized global flag before subcommand: fail closed to write.
            return "write";
        }
        break;
    }
    const sub = String(args[idx] ?? "");
    if (!sub) return "write";
    if (READ_ONLY_GIT_SUBCOMMANDS.has(sub)) return "read";
    if (sub === "stash") {
        const action = String(args[idx + 1] ?? "");
        return action === "list" ? "read" : "write";
    }
    return "write";
}

/**
 * Build a sanitized, non-personal Git author object for managed sandboxes.
 * Never emits a person's email address or sign-in name.
 */
export function sanitizeControlAuthor(
    owner: { displayName?: string | null; email?: string | null } | null | undefined,
): { name: string; email: string } {
    const rawName = typeof owner?.displayName === "string" ? owner.displayName.trim() : "";
    const safeName = rawName.length > 0 && !rawName.includes("@")
        ? rawName
        : "PilotSwarm Workspace";
    return { name: safeName, email: SYNTHETIC_WORKSPACE_EMAIL };
}

/**
 * Check managed control command arguments:
 * - Never forward portal host `cwd` (must use opaque workspace-relative `directory`).
 * - Never forward a personal email address or sign-in name in `author`.
 */
export function assertSafeControlArguments(args: Record<string, unknown>): void {
    if (!args || typeof args !== "object" || Array.isArray(args)) {
        throw new ToolsSandboxError({
            code: "INVALID_INPUT",
            retryable: false,
            message: "Managed control command arguments must be an object.",
        });
    }
    if ("cwd" in args && args.cwd !== undefined) {
        throw new ToolsSandboxError({
            code: "INVALID_INPUT",
            retryable: false,
            message: "Portal host cwd must not be sent to a managed sandbox; pass workspace-relative directory { folder, relativePath } instead.",
        });
    }
    if (args.author !== undefined && args.author !== null) {
        if (typeof args.author !== "object" || Array.isArray(args.author)) {
            throw new ToolsSandboxError({
                code: "INVALID_INPUT",
                retryable: false,
                message: "Managed control author must be an object or omitted.",
            });
        }
        const author = args.author as Record<string, unknown>;
        if (typeof author.email === "string" && author.email.length > 0 && author.email !== SYNTHETIC_WORKSPACE_EMAIL) {
            throw new ToolsSandboxError({
                code: "INVALID_INPUT",
                retryable: false,
                message: "Personal email addresses must not be sent to a managed sandbox in control arguments.",
            });
        }
        if (typeof author.name === "string" && author.name.includes("@")) {
            throw new ToolsSandboxError({
                code: "INVALID_INPUT",
                retryable: false,
                message: "Personal email or sign-in names must not be sent to a managed sandbox in author.name.",
            });
        }
    }
}

export interface ToolsSandboxControlChannelOptions {
    readonly providers: ToolsSandboxProviderRegistry | ToolsSandboxProviderRegistryView;
    readonly authority: ToolsSandboxAuthorityStore;
    readonly journal: ManagedToolCallJournalStore;
    readonly writerLeases: ToolsSandboxWriterLeaseStore;
    readonly ownerId: string;
    /** Override margin added above command `timeoutSeconds` (defaults to `CONTROL_COMMAND_DEADLINE_MARGIN_MS`). */
    readonly commandDeadlineMarginMs?: number;
    /** Override fallback `runCommand` deadline when no `timeoutSeconds` is set (defaults to `CONTROL_COMMAND_DEFAULT_DEADLINE_MS`). */
    readonly defaultCommandDeadlineMs?: number;
    /** Override fallback `runPortalFileCall` deadline (defaults to `CONTROL_FILE_CALL_DEADLINE_MS`). */
    readonly defaultFileCallDeadlineMs?: number;
}

export interface RunControlCommandInput {
    readonly sessionId: string;
    readonly operationId: string;
    readonly subCommandOrdinal?: number;
    readonly toolName: "workspace_git" | "canvas_command";
    readonly gitWhat?: string;
    readonly executionClass?: ToolsSandboxExecutionClass;
    readonly arguments: Record<string, unknown>;
    /** Folder name in `workspace.folders` for workspace_git or canvas_command. */
    readonly targetFolder?: string;
    readonly catalog: ToolsSandboxCatalog;
    readonly workspace?: ToolsSandboxWorkspace;
    readonly signal?: AbortSignal;
    /** Optional explicit SDK deadline in milliseconds (overrides `timeoutSeconds + margin`). */
    readonly deadlineMs?: number;
}

export interface RunManagedPortalFileCallInput {
    readonly sessionId: string;
    readonly surface: "portal" | "canvas";
    readonly workspace?: ToolsSandboxWorkspace;
    readonly filesConfig: WorkspaceFilesConfig;
    readonly op: string;
    readonly folderName: string;
    readonly toFolderName?: string;
    readonly request: Record<string, unknown>;
    readonly operationId?: string;
    readonly signal?: AbortSignal;
    /** Optional explicit SDK deadline in milliseconds (overrides `filesConfig.timeoutMs + margin`). */
    readonly deadlineMs?: number;
    /**
     * Tells the agent about the change. Called right before it (without this record, nothing is changed), and with its result after
     * it, also when the request has ended before. "unchanged": it was refused, and nothing happened.
     */
    readonly recordChange?: (changeId: string, end?: Record<string, any> | "unchanged") => Promise<void>;
}

/**
 * Bridge a `ToolsSandboxWriterLeaseStore` (nested journal shape or flat CMS
 * shape) to the canonical `CheckoutWriterLeaseStore` interface so
 * `runCoordinatedPortalFileCall`, `runCoordinatedCanvasFileCall` and
 * `withCheckoutWriterReservation` work with both store shapes.
 */
export function adaptWriterLeaseStoreToCheckoutStore(
    store: ToolsSandboxWriterLeaseStore | CheckoutWriterLeaseStore,
): CheckoutWriterLeaseStore {
    const normalizeRow = (row: any): CheckoutWriterLeaseRecord => {
        const holder = row?.holder ?? row ?? {};
        return {
            checkoutRef: String(row?.checkoutRef ?? ""),
            sandboxId: holder.sandboxId ?? row?.sandboxId ?? null,
            sessionId: String(holder.sessionId ?? row?.sessionId ?? ""),
            lifetimeId: String(holder.lifetimeId ?? row?.lifetimeId ?? ""),
            role: (holder.role ?? row?.role ?? "control") as ToolsSandboxMemberRole,
            holderId: String(holder.holderId ?? row?.holderId ?? `${holder.role ?? "control"}:${holder.sessionId ?? ""}:${holder.callId ?? ""}`),
            callId: String(holder.callId ?? row?.callId ?? ""),
            allocationId: holder.allocationId ?? row?.allocationId ?? null,
            startId: holder.startId ?? row?.startId ?? null,
            leaseEpoch: Number(holder.leaseEpoch ?? row?.leaseEpoch ?? 1),
            leaseState: (row?.leaseState ?? row?.state ?? "active") as ToolsSandboxWriterLeaseState,
            acquiredAt: String(row?.acquiredAt ?? ""),
            updatedAt: String(row?.updatedAt ?? ""),
        };
    };
    return {
        async reserve(req) {
            const res: any = await (store as any).reserve(req);
            if (res.ok) {
                return { ok: true, leases: (res.leases ?? []).map(normalizeRow) };
            }
            return {
                ok: false,
                code: "WORKSPACE_BUSY",
                retryable: true,
                message: res.message,
                conflicts: (res.conflicts ?? []).map(normalizeRow),
            };
        },
        async transition(req) {
            return (store as any).transition({
                ...req,
                state: req.leaseState,
                leaseState: req.leaseState,
            });
        },
        async release(req) {
            return (store as any).release(req);
        },
        async list(checkoutRefs) {
            const rows: any[] = await (store as any).list(checkoutRefs);
            return rows.map(normalizeRow);
        },
    };
}

export interface ToolsSandboxControlChannel {
    runCommand(input: RunControlCommandInput): Promise<CanvasCommandResult>;
    reconcileControlCalls(input: {
        readonly sessionId: string;
        readonly catalog: ToolsSandboxCatalog;
        readonly workspace?: ToolsSandboxWorkspace;
        readonly signal?: AbortSignal;
    }): Promise<ReconcileOutstandingCallsResult>;
    runPortalFileCall(input: RunManagedPortalFileCallInput): Promise<Record<string, any>>;
    assertActiveMemberForSandbox(sandboxId: string): Promise<void>;
    /** Starts the sandbox of a session, as a command of a person does, but runs no command. */
    startSandbox(input: {
        readonly sessionId: string;
        /** Refused if the session has another lifetime or another sandbox now. */
        readonly expected?: { readonly lifetimeId: string; readonly sandboxId: string };
        readonly catalog: ToolsSandboxCatalog;
        readonly workspace: ToolsSandboxWorkspace | null;
    }): Promise<void>;
    isManagedSession(sessionId: string): Promise<boolean>;
}

export function createToolsSandboxControlChannel(
    opts: ToolsSandboxControlChannelOptions,
): ToolsSandboxControlChannel {
    const commandDeadlineMarginMs = opts.commandDeadlineMarginMs ?? CONTROL_COMMAND_DEADLINE_MARGIN_MS;
    const defaultCommandDeadlineMs = opts.defaultCommandDeadlineMs ?? CONTROL_COMMAND_DEFAULT_DEADLINE_MS;
    const defaultFileCallDeadlineMs = opts.defaultFileCallDeadlineMs ?? CONTROL_FILE_CALL_DEADLINE_MS;
    // Wrap providers so acquire/invoke/lookup/cancel/readOutput honor signal abort
    // even when a wedged provider ignores AbortSignal and never settles.
    const boundedProviders = wrapProvidersWithSignalAbort(opts.providers);

    // Rely directly on ToolsSandboxDispatcher's single-flight acquire
    // (`_inFlightAcquires`) without wrapping authority in a fragile microtask priming gate.
    const dispatcher = new ToolsSandboxDispatcher({
        providers: boundedProviders,
        authority: opts.authority,
        journal: opts.journal,
        writerLeases: opts.writerLeases,
        ownerId: opts.ownerId,
        // Portal Git reads and declared canvas commands answer computeStopped
        // before reaching the control channel; immediate 503 on `stopping` (no 45 s wait) applies
        // only to an explicit person Git write (checkout / restore) during `stopping`.
        acquireStoppingMaxWaitMs: 0,
    });

    return {
        async isManagedSession(sessionId: string): Promise<boolean> {
            const row = await opts.authority.requireSessionSandboxBinding(sessionId);
            return row.kind !== "null";
        },

        async assertActiveMemberForSandbox(sandboxId: string): Promise<void> {
            const hasActive = opts.authority.hasActiveMemberForSandbox
                ? await opts.authority.hasActiveMemberForSandbox(sandboxId)
                : false;
            if (!hasActive) {
                throw new ToolsSandboxError({
                    code: "SANDBOX_NO_MEMBER",
                    retryable: false,
                    message: `Named sandbox "${sandboxId}" has no active bound session membership for portal control commands.`,
                });
            }
        },

        startSandbox: async (input) => await dispatcher.startSandbox({ ...input, role: "control" }),

        async reconcileControlCalls(input: {
            readonly sessionId: string;
            readonly catalog: ToolsSandboxCatalog;
            readonly workspace?: ToolsSandboxWorkspace;
            readonly signal?: AbortSignal;
        }): Promise<ReconcileOutstandingCallsResult> {
            // TLA+: docs/formal/tools-sandbox/ToolsSandboxMembers.tla Asks
            const binding = await opts.authority.requireSessionSandboxBinding(input.sessionId);
            if (binding.kind === "null" || !binding.sandboxId) {
                return { blocked: false, resolved: [] };
            }
            if (binding.membershipState !== "active") {
                throw new ToolsSandboxError({
                    code: "SANDBOX_DETACHED",
                    retryable: false,
                    message: `Session "${input.sessionId}" is ${binding.membershipState}; control reconciliation requires an active membership.`,
                });
            }
            return dispatcher.reconcileOutstandingCalls({
                sessionId: input.sessionId,
                role: "control",
                catalog: input.catalog,
                workspace: input.workspace,
                signal: input.signal,
            });
        },

        async runCommand(input: RunControlCommandInput): Promise<CanvasCommandResult> {
            // TLA+: docs/formal/tools-sandbox/ToolsSandboxMembers.tla TakeChannel, Start
            assertSafeControlArguments(input.arguments);
            const subOrdinal = input.subCommandOrdinal ?? 0;
            const callId = derivePortalControlCallId(input.operationId, subOrdinal);
            const sourceCallId = encodePortalSourceCallId(input.operationId);

            const binding = await opts.authority.requireSessionSandboxBinding(input.sessionId);
            if (binding.kind === "null" || !binding.sandboxId) {
                throw new ToolsSandboxError({
                    code: "INVALID_INPUT",
                    retryable: false,
                    message: `Session "${input.sessionId}" is a direct Worker (null) session and does not use the managed control channel.`,
                });
            }
            if (binding.membershipState !== "active") {
                throw new ToolsSandboxError({
                    code: "SANDBOX_DETACHED",
                    retryable: false,
                    message: `Session "${input.sessionId}" is ${binding.membershipState}; portal control commands require an active membership.`,
                });
            }

            const executionClass: ToolsSandboxExecutionClass = input.toolName === "workspace_git"
                ? (input.executionClass ?? classifyWorkspaceGitExecution(
                    input.gitWhat,
                    Array.isArray(input.arguments?.args) ? (input.arguments.args as string[]) : undefined,
                ))
                : "write";

            // Never run an unguarded control command when workspace descriptor is missing.
            if (!input.workspace) {
                throw new ToolsSandboxError({
                    code: "WORKSPACE_UNAVAILABLE",
                    retryable: false,
                    message: `Managed session "${input.sessionId}" has no resolved workspace descriptor; refusing unguarded ${input.toolName} call.`,
                });
            }

            const planFolder = input.targetFolder ?? input.workspace.workingDirectory?.folder ?? "";
            const planOp: CheckoutWriterOperation = input.toolName === "workspace_git"
                ? { kind: "workspace_git", folder: planFolder, mutates: executionClass === "write", unrestricted: false }
                : { kind: "canvas_command", folder: planFolder, canReachAllWritable: true };
            const plan = resolveCheckoutWriterPlan(input.workspace, planOp);
            if (!plan.ok) {
                throw new ToolsSandboxError({
                    code: plan.code,
                    retryable: plan.retryable,
                    message: plan.message,
                });
            }

            // Combine caller request signal with a bounded SDK deadline
            // (`timeoutSeconds * 1000 + CONTROL_COMMAND_DEADLINE_MARGIN_MS`, or fixed default).
            const argTimeoutSec = typeof input.arguments?.timeoutSeconds === "number"
                && Number.isFinite(input.arguments.timeoutSeconds)
                && input.arguments.timeoutSeconds > 0
                ? input.arguments.timeoutSeconds
                : undefined;
            const effectiveDeadlineMs = typeof input.deadlineMs === "number"
                && Number.isFinite(input.deadlineMs)
                && input.deadlineMs > 0
                ? input.deadlineMs
                : (argTimeoutSec !== undefined
                    ? argTimeoutSec * 1000 + commandDeadlineMarginMs
                    : defaultCommandDeadlineMs);
            const { signal: effectiveSignal, cleanup: cleanupDeadline } = combineDeadlineSignal(
                input.signal,
                effectiveDeadlineMs,
            );
            if (effectiveSignal.aborted) {
                cleanupDeadline();
                throw makeControlAbortError("invoke", effectiveSignal);
            }

            try {
                // Reconcile any orphaned pending control calls belonging to this owner (or dead owner)
                // before issuing a new command, so lost replies replay instead of re-executing.
                const outstandingControl = await opts.journal.listOutstandingCalls({
                    sandboxId: binding.sandboxId,
                    lifetimeId: binding.lifetimeId,
                    role: "control",
                });
                const hasPendingControl = outstandingControl.some((rec) => rec.status === "pending");
                if (hasPendingControl) {
                    await this.reconcileControlCalls({
                        sessionId: input.sessionId,
                        catalog: input.catalog,
                        workspace: input.workspace,
                        signal: effectiveSignal,
                    });
                }

                // workspace_git reserves the targeted checkout when mutating; canvas_command reserves all writable checkouts.
                const targetFolders = input.toolName === "workspace_git" && planFolder
                    ? [planFolder]
                    : undefined;

                const managedResult = await dispatcher.invoke({
                    sessionId: input.sessionId,
                    role: "control",
                    callId,
                    turnId: null,
                    sourceCallId,
                    name: input.toolName,
                    arguments: input.arguments,
                    executionClass,
                    catalog: input.catalog,
                    workspace: input.workspace,
                    targetFolders,
                    signal: effectiveSignal,
                });

                const payload = managedResult.result;
                if (payload && typeof payload === "object" && "stdout" in (payload as Record<string, unknown>)) {
                    const rec = payload as Record<string, unknown>;
                    return {
                        exitCode: typeof rec.exitCode === "number" ? rec.exitCode : (managedResult.exitCode ?? 0),
                        stdout: String(rec.stdout ?? ""),
                        stderr: String(rec.stderr ?? ""),
                        truncated: rec.truncated === true,
                        durationMs: typeof rec.durationMs === "number" ? rec.durationMs : 0,
                    };
                }
                return {
                    exitCode: managedResult.exitCode ?? 0,
                    stdout: typeof payload === "string" ? payload : JSON.stringify(payload ?? ""),
                    stderr: "",
                    truncated: false,
                    durationMs: 0,
                };
            } finally {
                cleanupDeadline();
            }
        },

        async runPortalFileCall(input: RunManagedPortalFileCallInput): Promise<Record<string, any>> {
            // Combine caller request signal + bounded SDK deadline for managed portal/canvas file calls.
            const cfgTimeoutMs = typeof input.filesConfig?.timeoutMs === "number"
                && Number.isFinite(input.filesConfig.timeoutMs)
                && input.filesConfig.timeoutMs > 0
                ? input.filesConfig.timeoutMs
                : undefined;
            const effectiveDeadlineMs = typeof input.deadlineMs === "number"
                && Number.isFinite(input.deadlineMs)
                && input.deadlineMs > 0
                ? input.deadlineMs
                : (cfgTimeoutMs !== undefined
                    ? cfgTimeoutMs + commandDeadlineMarginMs
                    : defaultFileCallDeadlineMs);
            const { signal: effectiveSignal, cleanup: cleanupDeadline } = combineDeadlineSignal(
                input.signal,
                effectiveDeadlineMs,
            );
            if (effectiveSignal.aborted) {
                cleanupDeadline();
                throw makeControlAbortError("file call", effectiveSignal);
            }
            const boundedFilesConfig: WorkspaceFilesConfig = {
                ...input.filesConfig,
                timeoutMs: Math.min(cfgTimeoutMs ?? DEFAULT_WORKSPACE_FILE_TIMEOUT_MS, Math.max(1, Math.ceil(effectiveDeadlineMs)), SANDBOX_FILE_CALL_LIMITS.timeoutMs),
                queueWaitMs: Math.min(input.filesConfig?.queueWaitMs ?? SANDBOX_FILE_CALL_LIMITS.queueWaitMs, SANDBOX_FILE_CALL_LIMITS.queueWaitMs),
            };
            // Distinguish pre-reservation deadline (nothing reserved/written -> retryable)
            // from post-reservation deadline (write may still finish in background -> non-retryable
            // CALL_OUTCOME_UNKNOWN while the background call releases its lease in finally).
            let writeCommittedOrReserved = false;

            const execute = async (): Promise<Record<string, any>> => {
            // TLA+: docs/formal/tools-sandbox/ToolsSandboxSaveLock.tla ReserveLock
            const binding = await opts.authority.requireSessionSandboxBinding(input.sessionId);
            if (binding.kind === "null" || !binding.sandboxId) {
                throw new ToolsSandboxError({
                    code: "INVALID_INPUT",
                    retryable: false,
                    message: `Session "${input.sessionId}" is a direct Worker (null) session, not managed.`,
                });
            }
            if (binding.membershipState !== "active") {
                throw new ToolsSandboxError({
                    code: "SANDBOX_DETACHED",
                    retryable: false,
                    message: `Session "${input.sessionId}" is ${binding.membershipState}; portal file operations require an active membership.`,
                });
            }
            assertSandboxedSessionHost();

            const isReadOnly = READ_ONLY_FILE_OPS.has(input.op);
            if (isReadOnly) {
                return runWorkspaceFileCall({ ...input.request, noLinks: true }, boundedFilesConfig);
            }

            if (!input.workspace) {
                throw new ToolsSandboxError({
                    code: "WORKSPACE_UNAVAILABLE",
                    retryable: false,
                    message: `Managed session "${input.sessionId}" has no resolved workspace descriptor; refusing unguarded ${input.surface} file write.`,
                });
            }

            const req = input.request;
            // Deterministic operation seed, hashed from the request, when the caller omits operationId (never randomUUID).
            const opSeed = typeof input.operationId === "string" && input.operationId.trim().length > 0
                ? input.operationId.trim()
                : `${input.surface}:${input.op}:${crypto.createHash("sha256").update(JSON.stringify([
                    binding.sessionId,
                    binding.lifetimeId,
                    input.surface,
                    input.op,
                    input.folderName,
                    input.toFolderName ?? null,
                    String(req.path ?? ""),
                    req.toPath !== undefined ? String(req.toPath) : null,
                    req.ifMatch ?? null,
                    typeof req.contentBase64 === "string"
                        ? crypto.createHash("sha256").update(req.contentBase64, "utf8").digest("hex")
                        : null,
                ]), "utf8").digest("hex").slice(0, 32)}`;
            // Its own prefix: a save has no row in the journal, and a Git command can have the same operationId.
            const callId = derivePortalControlCallId(opSeed).replace("ctrl:", "save:");
            const holder = {
                sandboxId: binding.sandboxId,
                sessionId: binding.sessionId,
                lifetimeId: binding.lifetimeId,
                role: "control" as const,
                holderId: `${opts.ownerId}|${callId}`,
                callId,
                allocationId: null,
                startId: null,
                leaseEpoch: Math.max(1, Number(binding.controlLeaseEpoch) || 1),
            };

            const toFolderName = input.toFolderName ?? input.folderName;
            const resolveFolder = (name: string): { base: string; rootPath: string } | null => {
                if (name === input.folderName) {
                    return { base: String(req.base), rootPath: String(req.rootPath) };
                }
                if (input.op === "move" && name === toFolderName && req.toBase && req.toRootPath) {
                    return { base: String(req.toBase), rootPath: String(req.toRootPath) };
                }
                return null;
            };

            const pathOf = (key: "path" | "toPath") => (typeof input.request?.[key] === "string" ? input.request[key] as string : undefined);
            // The person changes all of the home in the Workspace tab. A canvas app can only do what the sandbox can.
            const byPerson = input.surface === "portal" ? { byPerson: true as const } : {};
            const targetPlan = resolveCheckoutWriterPlan(
                input.workspace,
                input.op === "move"
                    ? { kind: "portal_file_move", folder: input.folderName, toFolder: toFolderName, path: pathOf("path"), toPath: pathOf("toPath"), ...byPerson }
                    : { kind: "portal_file_write", folder: input.folderName, path: pathOf("path"), ...byPerson },
            );
            const coordinatedCall: Record<string, unknown> = {
                op: input.op,
                folder: input.folderName,
                path: checkWorkspaceFilePath(req.path),
            };
            if (input.op === "write") {
                coordinatedCall.contentBase64 = req.contentBase64;
                if (req.ifMatch === null || typeof req.ifMatch === "string") coordinatedCall.ifMatch = req.ifMatch;
                coordinatedCall.createParents = req.createParents === true;
            } else if (input.op === "delete") {
                coordinatedCall.recursive = req.recursive === true;
            } else if (input.op === "move") {
                coordinatedCall.toFolder = toFolderName;
                coordinatedCall.toPath = checkWorkspaceFilePath(req.toPath);
            }

            // TLA+: docs/formal/tools-sandbox/ToolsSandboxSaveLock.tla EndSave
            const baseStore = adaptWriterLeaseStoreToCheckoutStore(opts.writerLeases);
            const store: CheckoutWriterLeaseStore = {
                ...baseStore,
                async reserve(reserveReq) {
                    if (effectiveSignal.aborted) {
                        throw makeControlAbortError("file call", effectiveSignal);
                    }
                    writeCommittedOrReserved = true;
                    return baseStore.reserve(reserveReq);
                },
            };
            // TLA+: docs/formal/tools-sandbox/ToolsSandboxSaveLock.tla ReserveLock
            if (effectiveSignal.aborted) {
                throw makeControlAbortError("file call", effectiveSignal);
            }
            if (!targetPlan.ok || targetPlan.checkoutRefs.length === 0) {
                writeCommittedOrReserved = true;
            }
            const { recordChange } = input;
            const changeId = crypto.randomUUID();
            let began = false;
            const beforeChange = recordChange && (async () => {
                // A move between two disks asks twice.
                if (began) return;
                await recordChange(changeId).catch((error) => {
                    throw new ToolsSandboxError({ code: "WORKSPACE_BUSY", retryable: true, message: `The file was not written: the database did not answer (${error?.message ?? error}).` });
                });
                began = true;
            });
            const ended = async (change: Promise<Record<string, any>>) => {
                const result = await change.catch(async (error) => {
                    if (began && error?.unchanged === true && hasPositiveNoMutationProof(error, true)) await recordChange!(changeId, "unchanged").catch(() => {});
                    throw error;
                });
                // Without this one, the agent has the record from before the change.
                await recordChange?.(changeId, result).catch(() => {});
                return result;
            };
            if (input.surface === "canvas") {
                return ended(runCoordinatedCanvasFileCall({
                    store,
                    workspace: input.workspace,
                    holder,
                    filesConfig: boundedFilesConfig,
                    resolveFolder,
                    call: coordinatedCall as unknown as WorkspaceFileCall,
                    bindingKind: binding.kind,
                    beforeChange,
                }));
            }
            return ended(runCoordinatedPortalFileCall({
                store,
                workspace: input.workspace,
                holder,
                filesConfig: boundedFilesConfig,
                resolveFolder,
                call: coordinatedCall as unknown as WorkspaceFileCall,
                bindingKind: binding.kind,
                noLinks: true,
                ...byPerson,
                beforeChange,
            }));
            };
            try {
                return await raceWithAbortSignal(
                    execute,
                    effectiveSignal,
                    () => (writeCommittedOrReserved
                        ? new ToolsSandboxError({
                            code: "CALL_OUTCOME_UNKNOWN",
                            retryable: false,
                            message: "The save got no answer in time. It may still be written. Check the file before you save again.",
                        })
                        : makeControlAbortError("file call", effectiveSignal)),
                );
            } finally {
                cleanupDeadline();
            }
        },
    };
}
