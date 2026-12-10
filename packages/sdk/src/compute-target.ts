/**
 * Compute targets and providers: the neutral, provider-independent description of where a session's Copilot runtime can run outside the worker.
 *
 * A TARGET is trusted worker configuration validated at construction. A session only NAMES one, by id, in its creation config:
 * `computeTarget: { targetId }`. Nothing else about the target is ever read from a session.
 *
 * A PROVIDER implements a compute backend identified by `kind` (for example `my-provider`) and declares which `statePolicy` values it supports.
 * Workers resolve `session.computeTarget.targetId -> target.kind -> provider` through `ComputeRegistry` and validate all enabled targets fail-closed at startup.
 */

/** A kind is a short lowercase label for the provider family (for example `my-provider`). */
export const COMPUTE_KIND_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** A target id is opaque: letters, digits and `._:-`, starting with a letter or digit. Never reused. */
export const COMPUTE_TARGET_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/**
 * The state policies a compute target may declare. This build implements "store-owned" (remote-store-owned.ts); a worker refuses to start with an enabled target
 * it cannot serve (PilotSwarmWorker's start check).
 */
export const COMPUTE_STATE_POLICIES = Object.freeze(["store-owned"] as const);
export type ComputeStatePolicy = (typeof COMPUTE_STATE_POLICIES)[number];

/**
 * The key of each state policy's own settings block on a target (`storeOwned` for `store-owned`). A target may carry the block of its own policy only. This module
 * checks that the block is plain JSON and freezes it; the policy's module validates what is in it when the worker starts, and a worker without that module
 * refuses to start with an enabled target of the policy. A policy added to COMPUTE_STATE_POLICIES adds its key here and its optional field to ComputeTarget.
 */
export const COMPUTE_POLICY_SETTINGS_KEYS: Readonly<Record<ComputeStatePolicy, string>> = Object.freeze({ "store-owned": "storeOwned" } as const);

export interface ComputeTarget {
    /** Routes a session to this target. Never reused. */
    id: string;
    /** Which registered provider serves the target. */
    kind: string;
    /** Explicit state durability policy for sessions running on this target. */
    statePolicy: ComputeStatePolicy;
    /** A label for people, for example in the portal. */
    displayName?: string | null;
    enabled: boolean;
    /** Settings of the `store-owned` state policy (that policy only), validated by its module when the worker starts. */
    storeOwned?: Record<string, unknown>;
    /** Provider-owned settings, plain JSON data. */
    config: Record<string, unknown>;
}

/** What a session's creation config holds: the id of the target it runs on, and nothing else. */
export interface SessionComputeTargetRef {
    targetId: string;
}

/** Why PilotSwarm asks a compute provider to release a session's resources: the session was deleted. */
export type ComputeSessionReleaseReason = "deleted";

export interface ComputeSessionReleaseRequest {
    readonly sessionId: string;
    /** The target the session's creation config names; the request goes to that target's provider only. */
    readonly targetId: string;
    readonly reason: ComputeSessionReleaseReason;
}

/**
 * A provider-neutral compute backend registered on a worker.
 *
 * Each provider owns one unique `kind` and declares which `statePolicy` values it implements. A state policy adds its own method to this interface, which a
 * provider implements when it declares that policy.
 */
export interface ComputeProvider {
    readonly kind: string;
    readonly supportedStatePolicies: readonly ComputeStatePolicy[];
    /**
     * `statePolicy: "store-owned"`: open one turn's lease to a remote runtime (remote-store-owned.ts). Its client is created for that turn of that session, with the
     * request's handler; a client is never shared by two sessions' leases at once.
     */
    openStoreOwned?(request: import("./remote-store-owned.js").RemoteStoreOwnedOpenRequest): Promise<import("./remote-store-owned.js").RemoteStoreOwnedLease>;
    /**
     * A session on one of this provider's targets was deleted. Best effort: sent when a worker that has this provider sees the deletion, never for a
     * session that only completed, was cancelled or failed. Some deletions run no worker activity at all (a delete through PilotSwarmClient.deleteSession,
     * or of a session with no live orchestration), and then nothing is sent, so a provider must also expire a session's resources on its own. May be
     * sent more than once for one session.
     */
    releaseSession?(request: ComputeSessionReleaseRequest): Promise<void> | void;
    /** Called when the worker stops to release provider-owned resources (slots, listeners, caches). */
    dispose?(): Promise<void> | void;
}

export interface ResolvedComputeTarget {
    readonly target: Readonly<ComputeTarget>;
    readonly provider: ComputeProvider;
}

export class ComputeTargetError extends Error {
    readonly code = "COMPUTE_TARGET_INVALID" as const;
    constructor(message: string) {
        super(`COMPUTE_TARGET_INVALID: ${message}`);
        this.name = "ComputeTargetError";
    }
}

/** @internal An object whose prototype is Object.prototype or null: not an array, a class instance or a function. */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

function ownValue(record: Record<string, unknown>, key: string): unknown {
    return Object.getOwnPropertyDescriptor(record, key)?.value;
}

function isComputeStatePolicy(value: unknown): value is ComputeStatePolicy {
    return typeof value === "string" && (COMPUTE_STATE_POLICIES as readonly string[]).includes(value);
}

/**
 * The elements of an array, read by index into a fresh array without calling any method of the input (an own `map` or iterator could run anything).
 * Undefined when an element is a hole or an accessor: worker configuration is dense plain data.
 */
function denseArrayElements(value: readonly unknown[]): unknown[] | undefined {
    const elements: unknown[] = [];
    for (let i = 0; i < value.length; i++) {
        const descriptor = Object.getOwnPropertyDescriptor(value, i);
        if (!descriptor || !("value" in descriptor)) return undefined;
        elements.push(descriptor.value);
    }
    return elements;
}

/**
 * Recursively validate and deep-clone plain JSON data (refusing functions, symbols, undefined, BigInt, non-finite numbers, sparse arrays, class instances
 * and cycles), then deep-freeze.
 */
function cloneAndFreezeJsonValue(value: unknown, seen: Set<object>): unknown {
    if (value === null || typeof value === "boolean" || typeof value === "string") return value;
    if (typeof value === "number") {
        if (!Number.isFinite(value)) throw new ComputeTargetError("compute target config must contain only finite JSON numbers");
        return value;
    }
    if (Array.isArray(value)) {
        if (seen.has(value)) throw new ComputeTargetError("compute target config must not contain circular references");
        const elements = denseArrayElements(value);
        if (!elements) throw new ComputeTargetError("compute target config arrays must be dense lists of plain JSON values");
        seen.add(value);
        try {
            return Object.freeze(elements.map((entry) => cloneAndFreezeJsonValue(entry, seen)));
        } finally {
            seen.delete(value);
        }
    }
    if (isPlainRecord(value)) {
        if (seen.has(value)) throw new ComputeTargetError("compute target config must not contain circular references");
        seen.add(value);
        try {
            const out: Record<string, unknown> = {};
            for (const key of Object.keys(value)) {
                if (key === "__proto__" || key === "constructor" || key === "prototype") {
                    throw new ComputeTargetError(`compute target config must not use reserved key ${key}`);
                }
                const entry = ownValue(value, key);
                if (entry === undefined) throw new ComputeTargetError(`compute target config key ${key} must not be undefined`);
                out[key] = cloneAndFreezeJsonValue(entry, seen);
            }
            return Object.freeze(out);
        } finally {
            seen.delete(value);
        }
    }
    throw new ComputeTargetError("compute target config must be plain JSON data");
}

/** A session's compute target reference, exactly `{ targetId }` with an opaque id; `undefined` when the session names none. Anything else is refused. */
export function parseSessionComputeTargetRef(value: unknown): Readonly<SessionComputeTargetRef> | undefined {
    if (value === undefined) return undefined;
    if (!isPlainRecord(value) || Object.keys(value).length !== 1 || !Object.hasOwn(value, "targetId")) {
        throw new ComputeTargetError("a session's compute target is exactly { targetId }");
    }
    const targetId = ownValue(value, "targetId");
    if (typeof targetId !== "string" || !COMPUTE_TARGET_ID_PATTERN.test(targetId)) {
        throw new ComputeTargetError("a session's compute target id is not an opaque id");
    }
    return Object.freeze({ targetId });
}

/**
 * @internal Refuses a session config that names a compute target together with a folder of the worker: a session workspace, folder defaults (null,
 * for none, is allowed) or a working directory. A session on a compute target runs there and takes no worker folder.
 */
export function assertComputeTargetPlacement(config: {
    computeTarget?: unknown; workspace?: unknown; workspaceDefaults?: unknown; workingDirectory?: unknown;
} | null | undefined): void {
    if (config?.computeTarget === undefined) return;
    if (config.workspace) {
        throw new ComputeTargetError("a session cannot configure both a compute target and a local session workspace");
    }
    if (config.workspaceDefaults !== undefined && config.workspaceDefaults !== null) {
        throw new ComputeTargetError("a session on a compute target cannot take the worker's default folders");
    }
    if (config.workingDirectory) {
        throw new ComputeTargetError("a session on a compute target cannot take a working directory on the worker");
    }
}

/**
 * @internal Where a session created from `config` runs, as createSession options. A session that starts another (a child, or an agent session it creates)
 * passes it on through this one function. With a compute target, the new session takes that target alone: the worker's folder defaults and working
 * directory are dropped, and a workspace is refused, as createSession refuses it. Without one, it takes its folders.
 */
export function inheritedPlacementOptions<W, D>(config: {
    computeTarget?: SessionComputeTargetRef; workspace?: W; workspaceDefaults?: D; workingDirectory?: string;
}): { computeTarget: SessionComputeTargetRef } | { workspace?: W; workspaceDefaults?: D; workingDirectory?: string } {
    if (config.computeTarget !== undefined) {
        if (config.workspace) {
            throw new ComputeTargetError("a session on a compute target runs there and cannot take a local session workspace");
        }
        return { computeTarget: config.computeTarget };
    }
    return {
        ...(config.workspace ? { workspace: config.workspace } : {}),
        ...(config.workspaceDefaults !== undefined ? { workspaceDefaults: config.workspaceDefaults } : {}),
        ...(config.workingDirectory ? { workingDirectory: config.workingDirectory } : {}),
    };
}

/** The top-level keys a compute target may have: its fields and each state policy's settings key. */
const COMPUTE_TARGET_KEYS: ReadonlySet<string> = new Set([
    "id", "kind", "statePolicy", "displayName", "enabled", "config", ...Object.values(COMPUTE_POLICY_SETTINGS_KEYS),
]);

/**
 * Validate and deep-freeze a trusted worker compute target record. A top-level key not in COMPUTE_TARGET_KEYS is refused, so a misspelt one is never
 * dropped unseen.
 */
export function parseComputeTarget(target: ComputeTarget): Readonly<ComputeTarget> {
    if (!isPlainRecord(target)) {
        throw new ComputeTargetError("a compute target must be a plain object");
    }
    const raw = target as unknown as Record<string, unknown>;
    for (const key of Object.keys(raw)) {
        if (!COMPUTE_TARGET_KEYS.has(key)) throw new ComputeTargetError(`a compute target has no field "${key}"`);
    }
    const id = ownValue(raw, "id");
    const kind = ownValue(raw, "kind");
    const statePolicy = ownValue(raw, "statePolicy");
    const displayName = ownValue(raw, "displayName");
    const enabled = ownValue(raw, "enabled");
    const rawConfig = ownValue(raw, "config");
    if (typeof id !== "string" || !COMPUTE_TARGET_ID_PATTERN.test(id)
        || typeof kind !== "string" || !COMPUTE_KIND_PATTERN.test(kind)
        || !isComputeStatePolicy(statePolicy)
        || typeof enabled !== "boolean"
        || !isPlainRecord(rawConfig)) {
        throw new ComputeTargetError("a compute target needs an opaque id, a kind, a valid statePolicy, boolean enabled and a plain config");
    }
    if (displayName !== undefined && displayName !== null && typeof displayName !== "string") {
        throw new ComputeTargetError("a compute target's displayName is a string when set");
    }
    const policySettings: Record<string, unknown> = {};
    for (const [policy, key] of Object.entries(COMPUTE_POLICY_SETTINGS_KEYS)) {
        const settings = ownValue(raw, key);
        if (settings === undefined) continue;
        if (policy !== statePolicy) {
            throw new ComputeTargetError(`${key} settings are valid only when statePolicy is ${policy}`);
        }
        if (!isPlainRecord(settings)) throw new ComputeTargetError(`${key} settings must be a plain object`);
        policySettings[key] = cloneAndFreezeJsonValue(settings, new Set());
    }
    return Object.freeze({
        id,
        kind,
        statePolicy,
        displayName: typeof displayName === "string" ? displayName : null,
        enabled,
        ...policySettings,
        config: cloneAndFreezeJsonValue(rawConfig, new Set()) as Record<string, unknown>,
    });
}

interface RegisteredProviderEntry {
    readonly kind: string;
    readonly supportedStatePolicies: readonly ComputeStatePolicy[];
    readonly provider: ComputeProvider;
}

function validateAndSnapshotComputeProvider(provider: ComputeProvider): RegisteredProviderEntry {
    if (!provider || typeof provider !== "object") {
        throw new ComputeTargetError("a compute provider must be an object");
    }
    const kind = provider.kind;
    if (typeof kind !== "string" || !COMPUTE_KIND_PATTERN.test(kind)) {
        throw new ComputeTargetError("a compute provider needs a lowercase kind matching COMPUTE_KIND_PATTERN");
    }
    const declared: unknown = provider.supportedStatePolicies;
    const policies = Array.isArray(declared) ? denseArrayElements(declared) : undefined;
    if (!policies || policies.length === 0 || !policies.every(isComputeStatePolicy)) {
        throw new ComputeTargetError(`compute provider ${kind} must declare at least one valid supportedStatePolicies entry, as a dense array`);
    }
    if (provider.openStoreOwned !== undefined && typeof provider.openStoreOwned !== "function") {
        throw new ComputeTargetError(`compute provider ${kind} openStoreOwned must be a function when set`);
    }
    if (provider.releaseSession !== undefined && typeof provider.releaseSession !== "function") {
        throw new ComputeTargetError(`compute provider ${kind} releaseSession must be a function when set`);
    }
    if (provider.dispose !== undefined && typeof provider.dispose !== "function") {
        throw new ComputeTargetError(`compute provider ${kind} dispose must be a function when set`);
    }
    return Object.freeze({
        kind,
        supportedStatePolicies: Object.freeze([...new Set(policies)]),
        provider,
    });
}

export interface ComputeRegistryOptions {
    targets?: readonly ComputeTarget[];
    providers?: readonly ComputeProvider[];
}

/**
 * Worker-scoped registry pairing trusted compute targets with registered compute providers.
 */
export class ComputeRegistry {
    private readonly targets = new Map<string, Readonly<ComputeTarget>>();
    private readonly providers = new Map<string, RegisteredProviderEntry>();
    private sealed = false;

    constructor(options: ComputeRegistryOptions = {}) {
        if (options.targets !== undefined) {
            if (!Array.isArray(options.targets)) throw new ComputeTargetError("computeTargets must be an array");
            for (const target of options.targets) this.addTarget(target);
        }
        if (options.providers !== undefined) {
            if (!Array.isArray(options.providers)) throw new ComputeTargetError("computeProviders must be an array");
            for (const provider of options.providers) this.registerProvider(provider);
        }
    }

    /** Seal the registry against further target or provider mutations (called synchronously at worker start). */
    seal(): void {
        this.sealed = true;
    }

    isSealed(): boolean {
        return this.sealed;
    }

    addTarget(target: ComputeTarget): Readonly<ComputeTarget> {
        if (this.sealed) throw new ComputeTargetError("cannot add compute targets after the registry is sealed");
        const parsed = parseComputeTarget(target);
        if (this.targets.has(parsed.id)) {
            throw new ComputeTargetError(`compute target ${parsed.id} is configured twice`);
        }
        this.targets.set(parsed.id, parsed);
        return parsed;
    }

    registerProvider(provider: ComputeProvider): void {
        if (this.sealed) throw new ComputeTargetError("cannot register compute providers after the registry is sealed");
        const entry = validateAndSnapshotComputeProvider(provider);
        if (this.providers.has(entry.kind)) {
            throw new ComputeTargetError(`compute provider for kind ${entry.kind} is already registered`);
        }
        this.providers.set(entry.kind, entry);
    }

    hasTargets(): boolean {
        return this.targets.size > 0;
    }

    hasProviders(): boolean {
        return this.providers.size > 0;
    }

    targetIds(): string[] {
        return [...this.targets.keys()];
    }

    providerKinds(): string[] {
        return [...this.providers.keys()];
    }

    getTarget(targetId: string): Readonly<ComputeTarget> | undefined {
        return this.targets.get(targetId);
    }

    getProvider(kind: string): ComputeProvider | undefined {
        return this.providers.get(kind)?.provider;
    }

    /**
     * Resolve an enabled target to its provider. Returns `undefined` when the target id is not registered or is disabled.
     * Throws `ComputeTargetError` when an enabled target has no matching provider or its provider does not support the target's statePolicy.
     */
    resolveTarget(targetId: string): ResolvedComputeTarget | undefined {
        const target = this.targets.get(targetId);
        if (!target || !target.enabled) return undefined;
        const entry = this.providers.get(target.kind);
        if (!entry) {
            throw new ComputeTargetError(`compute target ${target.id} requires unregistered provider kind ${target.kind}`);
        }
        if (!entry.supportedStatePolicies.includes(target.statePolicy)) {
            throw new ComputeTargetError(`compute provider ${entry.kind} does not support statePolicy ${target.statePolicy} required by target ${target.id}`);
        }
        return Object.freeze({ target, provider: entry.provider });
    }

    /**
     * Fail-closed startup validation: verifies every enabled target has a registered provider supporting its statePolicy,
     * and runs an optional caller check (e.g. a state policy's settings, provider method and store checks).
     */
    validateForStart(verifyTarget?: (resolved: ResolvedComputeTarget) => void): void {
        for (const target of this.targets.values()) {
            if (!target.enabled) continue;
            const resolved = this.resolveTarget(target.id)!;
            verifyTarget?.(resolved);
        }
    }

    /** Best-effort session release notification to the provider of the request's target (enabled or not). A target this registry does not hold reaches none. */
    async releaseSession(request: ComputeSessionReleaseRequest): Promise<void> {
        const entries: RegisteredProviderEntry[] = [];
        const target = typeof request.targetId === "string" ? this.targets.get(request.targetId) : undefined;
        const entry = target ? this.providers.get(target.kind) : undefined;
        if (entry && typeof entry.provider.releaseSession === "function") entries.push(entry);
        const results = await Promise.allSettled(
            entries.map((entry) => Promise.resolve().then(() => entry.provider.releaseSession!(request))),
        );
        for (let i = 0; i < results.length; i++) {
            const result = results[i]!;
            if (result.status === "rejected") {
                const msg = result.reason instanceof Error ? result.reason.message : String(result.reason);
                console.warn(`[ComputeRegistry] releaseSession failed for provider ${entries[i]!.kind}: ${msg}`);
            }
        }
    }

    /** Dispose every registered provider that implements `dispose()`. Runs all providers even if one fails, then throws the first failure. */
    async disposeAll(): Promise<void> {
        const results = await Promise.allSettled(
            [...this.providers.values()]
                .filter((entry) => typeof entry.provider.dispose === "function")
                .map((entry) => Promise.resolve().then(() => entry.provider.dispose!())),
        );
        for (const result of results) {
            if (result.status === "rejected") throw result.reason;
        }
    }
}
