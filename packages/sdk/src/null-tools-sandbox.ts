/**
 * Built-in Null (direct worker) ToolsSandbox implementation, internal
 * SystemToolsSandbox worker-control route, and ToolsSandboxProviderRegistry.
 *
 * Null keeps today's direct worker behavior untouched: same handlers, native
 * declarations, cancellation, and authority; no remote journal, no proxy, and
 * no-op lifecycle methods. Worker ({ kind: "null" }) sessions execute directly
 * without calling registry.acquire. SystemToolsSandbox is internal only and is
 * not exported from the public SDK entry point.
 */
import {
    NULL_TOOLS_SANDBOX_PROVIDER_ID,
    ToolsSandboxError,
    ToolsSandboxProviderError,
    isValidToolsSandboxIdentifier,
    validateToolsSandboxAcquired,
    validateToolsSandboxCatalog,
    validateToolsSandboxProfile,
    type ToolsSandbox,
    type ToolsSandboxAcquireRequest,
    type ToolsSandboxAcquired,
    type ToolsSandboxBinding,
    type ToolsSandboxCall,
    type ToolsSandboxCapabilitiesRequest,
    type ToolsSandboxManagedHandle,
    type ToolsSandboxMember,
    type ToolsSandboxProfile,
    type ToolsSandboxProvider,
    type ToolsSandboxReleaseSessionRequest,
    type ToolsSandboxResult,
} from "./tools-sandbox.js";
import type { ExtensionStorage } from "./extension-storage.js";

export const DEFAULT_PROVIDER_PROBE_TIMEOUT_MS = 10_000;
export const DEFAULT_DESCRIBE_WORKSPACE_TIMEOUT_MS = 30_000;

/**
 * Race an async provider/workspace
 * operation against an explicit timeout and/or AbortSignal.
 * - Checks signal.aborted before adding any listener.
 * - Always clears the unref'd timer and removes the abort listener on settle.
 * - Always consumes both outcomes of the underlying promise so an abandoned
 *   hung call can never trigger an unhandledRejection.
 */
export function raceWithTimeoutAndSignal<T>(
    run: (childSignal: AbortSignal) => Promise<T>,
    opts: {
        timeoutMs?: number;
        signal?: AbortSignal;
        makeTimeoutError?: () => Error;
        makeAbortError?: (reason: unknown) => Error;
    },
): Promise<T> {
    const childAbort = new AbortController();
    const makeAbort = opts.makeAbortError ?? ((reason: unknown) =>
        reason instanceof Error ? reason : Object.assign(new Error(String(reason ?? "Operation aborted.")), { code: "ABORTED" }));

    if (opts.signal?.aborted) {
        const err = makeAbort(opts.signal.reason);
        childAbort.abort(err);
        return Promise.reject(err);
    }

    return new Promise<T>((resolve, reject) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | null = null;

        const cleanup = () => {
            if (timer !== null) {
                clearTimeout(timer);
                timer = null;
            }
            if (opts.signal) {
                opts.signal.removeEventListener("abort", onOuterAbort);
            }
        };

        const finishResolve = (val: T) => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve(val);
        };

        const finishReject = (err: unknown) => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(err);
        };

        const onOuterAbort = () => {
            const err = makeAbort(opts.signal?.reason);
            if (!childAbort.signal.aborted) childAbort.abort(err);
            finishReject(err);
        };

        if (opts.signal) {
            opts.signal.addEventListener("abort", onOuterAbort, { once: true });
        }

        if (typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0) {
            timer = setTimeout(() => {
                const err = opts.makeTimeoutError
                    ? opts.makeTimeoutError()
                    : Object.assign(new Error(`Operation timed out after ${opts.timeoutMs} ms.`), { code: "OPERATION_TIMEOUT" });
                if (!childAbort.signal.aborted) childAbort.abort(err);
                finishReject(err);
            }, opts.timeoutMs);
            timer.unref?.();
        }

        let opPromise: Promise<T>;
        try {
            opPromise = Promise.resolve(run(childAbort.signal));
        } catch (syncErr) {
            finishReject(syncErr);
            return;
        }
        opPromise.then(finishResolve, finishReject);
    });
}

const RAW_PROVIDER_TARGET = Symbol("pilotswarm.toolsSandbox.rawProviderTarget");
const PROVIDER_INIT = Symbol("pilotswarm.toolsSandbox.providerInit");

/** The calls that wait for `init`, besides the two that have a time limit of their own. */
const CALLS_AFTER_INIT: ReadonlySet<unknown> = new Set([
    "acquire", "releaseSession", "stop", "release", "sweep", "sessionDehydrated", "sessionRehydrated",
] satisfies (keyof ToolsSandboxProvider)[]);
const INIT_TIMEOUT_MS = 30_000;
/** After a failed `init`, calls fail at once for this time. Then the next one tries it again. */
const INIT_PAUSE_MS = 5_000;

/** Runs `init` of a provider once, and again after it failed. */
class ProviderInit {
    private _open: ((providerId: string) => ExtensionStorage) | null = null;
    private _done: Promise<void> | null = null;

    constructor(private readonly _provider: ToolsSandboxProvider) {}

    get needed(): boolean {
        return this._provider.init !== undefined;
    }

    connect(open: (providerId: string) => ExtensionStorage): void {
        if (this._open) return;
        this._open = open;
        this._done = null; // A call before the start was refused. That answer is over now.
    }

    ready(): Promise<void> {
        if (!this.needed) return Promise.resolve();
        if (!this._done) {
            const attempt = this._run();
            this._done = attempt;
            attempt.catch(() => {
                setTimeout(() => { if (this._done === attempt) this._done = null; }, this._open ? INIT_PAUSE_MS : 0).unref?.();
            });
        }
        return this._done;
    }

    private async _run(): Promise<void> {
        const { id } = this._provider;
        const open = this._open;
        const unavailable = (message: string, cause?: unknown) => Object.assign(
            new ToolsSandboxProviderError({ code: "PROVIDER_UNAVAILABLE", retryable: true, message }), cause === undefined ? {} : { cause });
        if (!open) throw unavailable(`ToolsSandbox provider "${id}" has no storage yet.`);
        try {
            await raceWithTimeoutAndSignal(async (signal) => await this._provider.init!({ storage: open(id), signal }), {
                timeoutMs: INIT_TIMEOUT_MS,
                makeTimeoutError: () => new Error(`init() gave no answer in ${INIT_TIMEOUT_MS / 1_000} s.`),
            });
        } catch (error) {
            console.error(`[tools-sandbox] Provider "${id}" could not start. The next call tries it again:`, error);
            throw unavailable(`ToolsSandbox provider "${id}" could not start. The log of the Worker says why.`, error);
        }
    }
}

export function isToolsSandboxRegistryProxy(provider: ToolsSandboxProvider): boolean {
    return Boolean(provider && typeof provider === "object" && (provider as any)[RAW_PROVIDER_TARGET]);
}

function wrapProviderWithProbeDeadlines(
    provider: ToolsSandboxProvider,
    getTimeoutMs: () => number,
): ToolsSandboxProvider {
    const rawTarget: ToolsSandboxProvider = (provider as any)[RAW_PROVIDER_TARGET] ?? provider;
    if (rawTarget.id === NULL_TOOLS_SANDBOX_PROVIDER_ID) {
        return rawTarget;
    }
    // Use an unfrozen private delegate (`Object.create(rawTarget)`) as the
    // Proxy target while delegating every property read, lookup, own-key inspection,
    // and prototype check to `rawTarget`. Because the private delegate has zero own
    // properties and can never be frozen by callers, the `get` trap never violates
    // the ECMAScript non-writable/non-configurable own-data-property Proxy invariant
    // — whether `rawTarget` is frozen BEFORE or AFTER registration — while keeping
    // class-based and mutable providers' wrapping, 10 s probe races, `instanceof`,
    // prototype chain, symbol properties, and optional method checks identical.
    const proxyTarget: ToolsSandboxProvider = Object.create(rawTarget);
    // A client of a turn (_startOnShared) gets the providers of its Worker, which have their storage already.
    const init: ProviderInit = (provider as any)[PROVIDER_INIT] ?? new ProviderInit(rawTarget);
    return new Proxy(proxyTarget, {
        get(_target, prop) {
            if (prop === RAW_PROVIDER_TARGET) return rawTarget;
            if (prop === PROVIDER_INIT) return init;
            if (prop === "init") return undefined; // Only ProviderInit calls it.
            if (prop === "listProfiles") {
                return () => {
                    const timeoutMs = getTimeoutMs();
                    return raceWithTimeoutAndSignal(
                        (childSignal) => init.needed ? init.ready().then(() => {
                            childSignal.throwIfAborted(); // Nobody waits any more.
                            return rawTarget.listProfiles();
                        }) : rawTarget.listProfiles(),
                        {
                            timeoutMs,
                            makeTimeoutError: () => new ToolsSandboxProviderError({
                                code: "PROVIDER_UNAVAILABLE",
                                retryable: true,
                                message: `ToolsSandbox provider "${rawTarget.id}" listProfiles() timed out after ${timeoutMs} ms.`,
                            }),
                        },
                    );
                };
            }
            if (prop === "getExecutorCapabilities") {
                const orig = Reflect.get(rawTarget, prop, rawTarget);
                if (typeof orig !== "function") return orig;
                return (req: ToolsSandboxCapabilitiesRequest) => {
                    const timeoutMs = getTimeoutMs();
                    const callerSignal = req && typeof req === "object" ? req.signal : undefined;
                    return raceWithTimeoutAndSignal(
                        (childSignal) => {
                            const withSignal: ToolsSandboxCapabilitiesRequest = req && typeof req === "object"
                                ? { ...req, signal: childSignal }
                                : req;
                            return init.needed ? init.ready().then(() => {
                                childSignal.throwIfAborted();
                                return orig.call(rawTarget, withSignal);
                            }) : orig.call(rawTarget, withSignal);
                        },
                        {
                            timeoutMs,
                            signal: callerSignal,
                            makeTimeoutError: () => new ToolsSandboxProviderError({
                                code: "PROVIDER_UNAVAILABLE",
                                retryable: true,
                                message: `ToolsSandbox provider "${rawTarget.id}" getExecutorCapabilities() timed out after ${timeoutMs} ms.`,
                            }),
                        },
                    );
                };
            }
            const val = Reflect.get(rawTarget, prop, rawTarget);
            if (prop === "files" && val) {
                // These calls wait for `init` too.
                const files = Object.fromEntries((["list", "stat", "read", "git"] as const).filter((name) => typeof val[name] === "function")
                    .map((name) => [name, async (at: any) => { if (init.needed) await init.ready(); return await val[name](at); }]));
                return { ...files, ...(val.workspaceRoots ? { workspaceRoots: val.workspaceRoots } : {}) };
            }
            if (typeof val !== "function") return val;
            if (!init.needed || !CALLS_AFTER_INIT.has(prop)) return val.bind(rawTarget);
            return async (...args: any[]) => {
                const signal: AbortSignal | undefined = args[0]?.signal;
                const makeAbortError = () => new ToolsSandboxProviderError({ code: "PROVIDER_UNAVAILABLE", retryable: true, message: "aborted before the call" });
                await raceWithTimeoutAndSignal(() => init.ready(), { signal, makeAbortError });
                if (signal?.aborted) throw makeAbortError();
                return await val.apply(rawTarget, args);
            };
        },
        set(_target, prop, value) {
            return Reflect.set(rawTarget, prop, value, rawTarget);
        },
        has(_target, prop) {
            return Reflect.has(rawTarget, prop);
        },
        getPrototypeOf() {
            return Reflect.getPrototypeOf(rawTarget);
        },
        ownKeys() {
            return Reflect.ownKeys(rawTarget);
        },
        getOwnPropertyDescriptor(_target, prop) {
            const desc = Reflect.getOwnPropertyDescriptor(rawTarget, prop);
            if (!desc) return undefined;
            if (desc.get || desc.set) {
                return {
                    configurable: true,
                    enumerable: desc.enumerable,
                    ...(desc.get ? { get: desc.get.bind(rawTarget) } : {}),
                    ...(desc.set ? { set: desc.set.bind(rawTarget) } : {}),
                };
            }
            return {
                configurable: true,
                enumerable: desc.enumerable,
                writable: true,
                value: desc.value,
            };
        },
    });
}

export type DirectToolsSandboxExecutor =
    | ToolsSandbox
    | ((call: ToolsSandboxCall, signal: AbortSignal) => Promise<ToolsSandboxResult>);

function toDirectInvoke(executor: DirectToolsSandboxExecutor): ToolsSandbox["invoke"] {
    if (typeof executor === "function") return executor;
    if (executor && typeof executor.invoke === "function") {
        return (call, signal) => executor.invoke(call, signal);
    }
    throw new ToolsSandboxError({
        code: "INVALID_INPUT",
        retryable: false,
        message: "Direct ToolsSandbox executor must be a function or ToolsSandbox object.",
    });
}

/**
 * Direct Worker tool execution with zero wrapping, remote journaling, or
 * duplicate suppression. Passes call and AbortSignal straight through.
 */
export class NullToolsSandbox implements ToolsSandbox {
    readonly invoke: (call: ToolsSandboxCall, signal: AbortSignal) => Promise<ToolsSandboxResult>;

    constructor(executor: DirectToolsSandboxExecutor) {
        this.invoke = toDirectInvoke(executor);
    }
}

export type DirectToolsSandboxResolver = (request: ToolsSandboxAcquireRequest) => ToolsSandbox;

export interface NullToolsSandboxProviderOptions {
    resolveSandbox: DirectToolsSandboxResolver;
}

/**
 * Built-in provider for `{ kind: "null" }` (Worker) sessions.
 *
 * When instantiated without an executor (as in the worker catalog), it serves
 * catalog listing and no-op lifecycle/release methods while refusing acquire()
 * directly so no caller can obtain a throwing placeholder. When instantiated
 * with an explicit direct executor (such as in the contract suite), it accepts
 * only `binding: null` and returns `{ kind: "direct", sandbox }`.
 */
export class NullToolsSandboxProvider implements ToolsSandboxProvider {
    readonly id = NULL_TOOLS_SANDBOX_PROVIDER_ID;
    private readonly _resolveSandbox: DirectToolsSandboxResolver | null;

    constructor(executor?: DirectToolsSandboxExecutor | NullToolsSandboxProviderOptions) {
        if (executor === undefined) {
            this._resolveSandbox = null;
        } else if (typeof executor === "object" && executor !== null && "resolveSandbox" in executor) {
            if (typeof executor.resolveSandbox !== "function") {
                throw new ToolsSandboxError({
                    code: "INVALID_INPUT",
                    retryable: false,
                    message: "NullToolsSandboxProvider options.resolveSandbox must be a function.",
                });
            }
            this._resolveSandbox = executor.resolveSandbox;
        } else {
            const sandbox = executor instanceof NullToolsSandbox ? executor : new NullToolsSandbox(executor);
            this._resolveSandbox = () => sandbox;
        }
    }

    async listProfiles(): Promise<readonly ToolsSandboxProfile[]> {
        return [];
    }

    async acquire(request: ToolsSandboxAcquireRequest): Promise<ToolsSandboxAcquired> {
        if (!request || request.binding !== null) {
            throw new ToolsSandboxError({
                code: "INVALID_INPUT",
                retryable: false,
                message: "NullToolsSandboxProvider only accepts binding: null; managed bindings never fall back to the worker.",
            });
        }
        if (!this._resolveSandbox) {
            throw new ToolsSandboxError({
                code: "INVALID_INPUT",
                retryable: false,
                message: "Worker (null) sessions execute directly without acquiring a sandbox handle.",
            });
        }
        return { kind: "direct", sandbox: this._resolveSandbox(request) };
    }

    async sessionDehydrated(_binding: ToolsSandboxBinding, _member: ToolsSandboxMember): Promise<void> {
        // No-op for direct Worker execution.
    }

    async sessionRehydrated(_binding: ToolsSandboxBinding, _member: ToolsSandboxMember): Promise<void> {
        // No-op for direct Worker execution.
    }

    async releaseSession(request: ToolsSandboxReleaseSessionRequest): Promise<void> {
        if (!request || request.binding !== null) throw this._hasNoSandbox();
    }

    async stop(): Promise<void> {
        throw this._hasNoSandbox();
    }

    async release(): Promise<void> {
        // The Worker keeps nothing for a sandbox.
    }

    private _hasNoSandbox(): ToolsSandboxError {
        return new ToolsSandboxError({
            code: "INVALID_INPUT",
            retryable: false,
            message: "NullToolsSandboxProvider has no sandbox to stop, and releases a session only with binding: null.",
        });
    }
}

/** @internal */
export type SystemToolsSandboxAuthorizer = (
    call: ToolsSandboxCall,
    signal: AbortSignal,
) => void | Promise<void>;

/**
 * Internal worker-side route for trusted PilotSwarm control tools (such as
 * scheduling, facts, and orchestration control). Requires a per-call authorizer,
 * is never exported from the public SDK, and is never a ToolsSandboxSelection.
 *
 * @internal
 */
export class SystemToolsSandbox implements ToolsSandbox {
    readonly invoke: (call: ToolsSandboxCall, signal: AbortSignal) => Promise<ToolsSandboxResult>;

    constructor(executor: DirectToolsSandboxExecutor, authorize: SystemToolsSandboxAuthorizer) {
        const directInvoke = toDirectInvoke(executor);
        if (typeof authorize !== "function") {
            throw new ToolsSandboxError({
                code: "INVALID_INPUT",
                retryable: false,
                message: "SystemToolsSandbox requires a per-call authorize function.",
            });
        }
        this.invoke = async (call, signal) => {
            await authorize(call, signal);
            return directInvoke(call, signal);
        };
    }
}

export interface RegisteredToolsSandboxProfile {
    readonly providerId: string;
    readonly profile: ToolsSandboxProfile;
}

/** Read-only surface exposed by PilotSwarmWorker.toolsSandboxRegistry. */
export interface ToolsSandboxProviderRegistryView {
    readonly isRegistrationClosed: boolean;
    get(providerId: string): ToolsSandboxProvider | undefined;
    listProviders(): readonly ToolsSandboxProvider[];
    listProfiles(): Promise<readonly RegisteredToolsSandboxProfile[]>;
    resolveProfile(profileId: string): Promise<RegisteredToolsSandboxProfile>;
    acquire(request: ToolsSandboxAcquireRequest): Promise<ToolsSandboxManagedHandle>;
}

/**
 * Trusted provider catalog owned by PilotSwarmWorker (and management services).
 * Always includes the built-in NullToolsSandboxProvider, enforces unique
 * provider IDs and globally unambiguous profile IDs, closes registration on
 * worker start, derives the provider from request.binding, and validates every
 * acquired handle before any tool call runs.
 */
export class ToolsSandboxProviderRegistry implements ToolsSandboxProviderRegistryView {
    private readonly _providers = new Map<string, ToolsSandboxProvider>();
    private _registrationClosed = false;
    private _probeTimeoutMs: number;
    private readonly _readOnlyView: ToolsSandboxProviderRegistryView;

    constructor(
        nullProvider: NullToolsSandboxProvider = new NullToolsSandboxProvider(),
        opts?: { /** @internal */ probeTimeoutMs?: number },
    ) {
        this._probeTimeoutMs = typeof opts?.probeTimeoutMs === "number" && Number.isFinite(opts.probeTimeoutMs) && opts.probeTimeoutMs > 0
            ? Math.max(20, Math.round(opts.probeTimeoutMs))
            : DEFAULT_PROVIDER_PROBE_TIMEOUT_MS;
        this._providers.set(NULL_TOOLS_SANDBOX_PROVIDER_ID, nullProvider);
        const self = this;
        this._readOnlyView = Object.freeze({
            get isRegistrationClosed() { return self.isRegistrationClosed; },
            get: (providerId: string) => self.get(providerId),
            listProviders: () => self.listProviders(),
            listProfiles: () => self.listProfiles(),
            resolveProfile: (profileId: string) => self.resolveProfile(profileId),
            acquire: (request: ToolsSandboxAcquireRequest) => self.acquire(request),
        });
    }

    /** @internal Override probe timeout (ms) for listProfiles / getExecutorCapabilities in tests. */
    setProbeTimeoutMs(timeoutMs: number): void {
        if (typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0) {
            this._probeTimeoutMs = Math.max(20, Math.round(timeoutMs));
        }
    }

    get isRegistrationClosed(): boolean {
        return this._registrationClosed;
    }

    /**
     * @internal Gives each provider its storage and calls its `init`. It does not fail: a provider that could not start fails
     * its own calls, and the sessions without a sandbox go on.
     */
    async startProviders(open: (providerId: string) => ExtensionStorage): Promise<void> {
        await Promise.all([...this._providers.values()].map(async (provider) => {
            const init: ProviderInit | undefined = (provider as any)[PROVIDER_INIT];
            init?.connect(open);
            await init?.ready().catch(() => {});
        }));
    }

    /** Permanently close provider registration (called on worker start). */
    freeze(): void {
        this._registrationClosed = true;
    }

    /** Return a frozen read-only view without register() or freeze(). */
    asReadOnlyView(): ToolsSandboxProviderRegistryView {
        return this._readOnlyView;
    }

    register(provider: ToolsSandboxProvider): void {
        if (this._registrationClosed) {
            throw new ToolsSandboxError({
                code: "INVALID_INPUT",
                retryable: false,
                message: "Cannot register a ToolsSandboxProvider after startup.",
            });
        }
        if (!provider || typeof provider !== "object") {
            throw new ToolsSandboxError({
                code: "INVALID_INPUT",
                retryable: false,
                message: "ToolsSandboxProvider must be an object.",
            });
        }
        if (!isValidToolsSandboxIdentifier(provider.id)) {
            throw new ToolsSandboxError({
                code: "INVALID_INPUT",
                retryable: false,
                message: "ToolsSandboxProvider.id must be a valid identifier.",
            });
        }
        if (provider.id === NULL_TOOLS_SANDBOX_PROVIDER_ID) {
            throw new ToolsSandboxError({
                code: "INVALID_INPUT",
                retryable: false,
                message: `Provider id "${NULL_TOOLS_SANDBOX_PROVIDER_ID}" is reserved for the built-in Null provider.`,
            });
        }
        if (this._providers.has(provider.id)) {
            throw new ToolsSandboxError({
                code: "INVALID_INPUT",
                retryable: false,
                message: `Duplicate ToolsSandboxProvider id "${provider.id}".`,
            });
        }
        const twin = [...this._providers.keys()].find((id) => id.toLowerCase() === provider.id.toLowerCase());
        if (twin !== undefined) {
            throw new ToolsSandboxError({
                code: "INVALID_INPUT",
                retryable: false,
                message: `ToolsSandboxProvider ids "${twin}" and "${provider.id}" differ only in case. Each provider has a folder with its id in a person's home, and a disk can ignore case.`,
            });
        }
        const missing = (["listProfiles", "acquire", "releaseSession", "stop", "release"] as const)
            .filter((method) => typeof provider[method] !== "function");
        if (missing.length > 0) {
            throw new ToolsSandboxError({
                code: "INVALID_INPUT",
                retryable: false,
                message: `ToolsSandboxProvider "${provider.id}" must implement ${missing.map((method) => `${method}()`).join(", ")}.`,
            });
        }
        if ([provider.init, provider.sessionDehydrated, provider.sessionRehydrated, provider.sweep]
            .some((hook) => hook !== undefined && typeof hook !== "function")) {
            throw new ToolsSandboxError({
                code: "INVALID_INPUT",
                retryable: false,
                message: `ToolsSandboxProvider "${provider.id}" lifecycle hooks must be functions when defined.`,
            });
        }
        const files = provider.files;
        if (files !== undefined && !(["list", "stat", "read"] as const).every((name) => typeof files?.[name] === "function")) {
            throw new ToolsSandboxError({
                code: "INVALID_INPUT",
                retryable: false,
                message: `The files of ToolsSandboxProvider "${provider.id}" need list(), stat() and read().`,
            });
        }
        const roots = files?.workspaceRoots;
        if (roots !== undefined && (!Array.isArray(roots) || roots.length > 4 || !roots.every((name) => typeof name === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)))) {
            throw new ToolsSandboxError({
                code: "INVALID_INPUT",
                retryable: false,
                message: `files.workspaceRoots of ToolsSandboxProvider "${provider.id}" must be the names of at most 4 workspace roots.`,
            });
        }
        this._providers.set(
            provider.id,
            wrapProviderWithProbeDeadlines(provider, () => this._probeTimeoutMs),
        );
    }

    get(providerId: string): ToolsSandboxProvider | undefined {
        return this._providers.get(providerId);
    }

    listProviders(): readonly ToolsSandboxProvider[] {
        return Object.freeze([...this._providers.values()]);
    }

    async listProfiles(): Promise<readonly RegisteredToolsSandboxProfile[]> {
        const result: RegisteredToolsSandboxProfile[] = [];
        const seenProfileIds = new Map<string, string>();

        for (const [providerId, provider] of this._providers.entries()) {
            const profiles = await provider.listProfiles();
            if (!Array.isArray(profiles)) {
                throw new ToolsSandboxError({
                    code: "INVALID_INPUT",
                    retryable: false,
                    message: `Provider "${providerId}" listProfiles() must return an array.`,
                });
            }
            for (const raw of profiles) {
                const profile = validateToolsSandboxProfile(raw);
                const existingOwner = seenProfileIds.get(profile.profileId);
                if (existingOwner !== undefined) {
                    throw new ToolsSandboxError({
                        code: "INVALID_INPUT",
                        retryable: false,
                        message: `Ambiguous profileId "${profile.profileId}" published by both "${existingOwner}" and "${providerId}".`,
                    });
                }
                seenProfileIds.set(profile.profileId, providerId);
                result.push(Object.freeze({ providerId, profile }));
            }
        }
        return Object.freeze(result);
    }

    async resolveProfile(profileId: string): Promise<RegisteredToolsSandboxProfile> {
        if (!isValidToolsSandboxIdentifier(profileId)) {
            throw new ToolsSandboxError({
                code: "INVALID_INPUT",
                retryable: false,
                message: "profileId must be a valid identifier.",
            });
        }
        const all = await this.listProfiles();
        const found = all.find((entry) => entry.profile.profileId === profileId);
        if (!found || !found.profile.available) {
            throw new ToolsSandboxProviderError({
                code: "PROFILE_UNAVAILABLE",
                retryable: false,
                message: `ToolsSandbox profile "${profileId}" is unavailable.`,
            });
        }
        return found;
    }

    /**
     * Acquire a managed sandbox handle by deriving the target provider from
     * `request.binding.providerId`. Worker ({ kind: "null" }) sessions execute
     * directly and never call registry.acquire().
     */
    async acquire(request: ToolsSandboxAcquireRequest): Promise<ToolsSandboxManagedHandle> {
        if (!request || typeof request !== "object" || !request.binding || typeof request.binding !== "object") {
            throw new ToolsSandboxError({
                code: "SANDBOX_BINDING_MISSING",
                retryable: false,
                message: "Managed acquisition requires a non-null ToolsSandboxBinding; Worker (null) sessions execute directly.",
            });
        }
        const providerId = request.binding.providerId;
        if (!isValidToolsSandboxIdentifier(providerId)) {
            throw new ToolsSandboxError({
                code: "SANDBOX_BINDING_MISSING",
                retryable: false,
                message: "ToolsSandboxBinding.providerId is missing or invalid.",
            });
        }
        if (providerId === NULL_TOOLS_SANDBOX_PROVIDER_ID) {
            throw new ToolsSandboxError({
                code: "INVALID_INPUT",
                retryable: false,
                message: "Worker (null) sessions execute directly and must not call registry.acquire().",
            });
        }
        if (request.intent !== undefined && request.intent !== "invoke" && request.intent !== "reconcile") {
            throw new ToolsSandboxError({
                code: "INVALID_INPUT",
                retryable: false,
                message: `Unsupported ToolsSandboxAcquireRequest.intent "${String(request.intent)}"; expected "invoke" or "reconcile".`,
            });
        }
        // Fail closed on invalid catalog.ref, catalog.digest, or catalog.tools on
        // invoke acquires; reconcile acquires never validate the caller's current catalog.
        const acquireRequest = request.intent === "reconcile"
            ? request
            : { ...request, catalog: validateToolsSandboxCatalog(request.catalog) };
        const provider = this._providers.get(providerId);
        if (!provider) {
            throw new ToolsSandboxProviderError({
                code: "PROVIDER_UNAVAILABLE",
                retryable: true,
                message: `ToolsSandbox provider "${providerId}" is not registered on this worker.`,
            });
        }
        // Never enter provider.acquire with an already-aborted
        // signal. Throw a transient PROVIDER_UNAVAILABLE so every classifier keeps (never marks
        // the call unknown on a changed start).
        if (acquireRequest.signal?.aborted) {
            throw new ToolsSandboxProviderError({
                code: "PROVIDER_UNAVAILABLE",
                retryable: true,
                message: "aborted before the call",
            });
        }
        const acquired = await provider.acquire(acquireRequest);
        const validated = validateToolsSandboxAcquired(providerId, request, acquired);
        if (validated.kind !== "managed") {
            throw new ToolsSandboxError({
                code: "INVALID_INPUT",
                retryable: false,
                message: `Managed provider "${providerId}" must return a managed handle.`,
            });
        }
        return validated;
    }
}
