/**
 * @internal The worker's side of every remote runtime, in one place: which session is bound to which remote Copilot client for the turn in progress, the
 * model grant each bound session may use, the compute registry, and everything a remote runtime must not receive. SessionManager owns one instance and
 * forwards its public remote-runtime methods here; it keeps only the warm session handles, which it owns for local and remote sessions alike.
 */
import { RemoteRuntimeRequestHandler, redactProviderSecrets, remoteSessionGrant, type RemoteSessionGrant } from "./compute-runtime.js";
import { COMPUTE_TARGET_ID_PATTERN, ComputeTargetError, type ComputeRegistry, type SessionComputeTargetRef } from "./compute-target.js";
import {
    RemoteRuntimeError, assertRemoteRuntimeBinding, type RemoteRuntimeBindOptions, type RemoteRuntimeBinding, type RemoteRuntimeBindingToken,
} from "./remote-runtime.js";

/** A session's binding for its turn, on the compute target `targetId`. `resume`: the remote already holds the native session. */
export interface RemoteRuntimeEntry {
    readonly binding: RemoteRuntimeBinding;
    readonly token: RemoteRuntimeBindingToken;
    readonly targetId: string;
    readonly resume: boolean;
}

/** A session's model grant and the binding it was made for: it lasts no longer than that binding. */
interface GrantEntry {
    readonly token: RemoteRuntimeBindingToken;
    readonly grant: RemoteSessionGrant;
}

/** How long a deleted session's provider release may hold the delete. */
const PROVIDER_RELEASE_DEADLINE_MS = 5_000;

/** A turn whose binding was released, or cleared by a shutdown, while it was opening: refused for a retry. */
export function remoteBindingEnded(): RemoteRuntimeError {
    return new RemoteRuntimeError("REMOTE_RUNTIME_UNAVAILABLE", "the remote runtime this turn was bound to is no longer bound", { terminal: false });
}

export class RemoteRuntimeHost {
    private readonly bindings = new Map<string, RemoteRuntimeEntry>();
    private readonly grants = new Map<string, GrantEntry>();
    /** The session each bound remote client serves: a client routes tool calls, permissions and hooks by the session id its remote reports. */
    private readonly boundClients = new Map<object, string>();
    /** Worker-scoped compute targets and providers (opt-in). Null when unset. */
    registry: ComputeRegistry | null = null;

    /**
     * Bind a started remote client to a session for its turn on the compute target `options.targetId`. Returns the token that alone may release this
     * binding. A client serves one session at a time: one bound to another session is refused until that binding ends.
     */
    bind(sessionId: string, binding: RemoteRuntimeBinding, options: RemoteRuntimeBindOptions): RemoteRuntimeBindingToken {
        assertRemoteRuntimeBinding(binding);
        const targetId = options?.targetId;
        const resume = options?.resume;
        if (typeof sessionId !== "string" || !sessionId || typeof targetId !== "string" || !COMPUTE_TARGET_ID_PATTERN.test(targetId)
            || typeof resume !== "boolean") {
            throw new RemoteRuntimeError("REMOTE_RUNTIME_INVALID",
                "a remote runtime binding needs a session id, the opaque id of its compute target and whether the remote holds the conversation (resume)");
        }
        if (this.bindings.has(sessionId)) {
            throw new RemoteRuntimeError("REMOTE_RUNTIME_BOUND", "a remote runtime is already bound for this session", { terminal: false });
        }
        if (this.boundClients.has(binding.client)) {
            throw new RemoteRuntimeError("REMOTE_RUNTIME_BOUND", "this remote runtime is already bound to another session", { terminal: false });
        }
        const token: RemoteRuntimeBindingToken = Symbol(`remote-runtime:${sessionId}`);
        this.bindings.set(sessionId, { binding, token, targetId, resume });
        this.boundClients.set(binding.client, sessionId);
        return token;
    }

    /**
     * The binding the turn of a session that names `computeTarget` runs on. A binding is used only for a target this worker has and has enabled. A worker
     * with compute targets is the authority on them: a target that is disabled or not among them is refused for good, as is a binding opened for another
     * target. A worker with no targets (no registry, none configured, or providers only) refuses for a retry, bound or not, because another worker may
     * have the target. An enabled target with no remote runtime bound for the turn is refused for a retry too: a later turn may bind one.
     */
    requireBinding(sessionId: string, computeTarget: SessionComputeTargetRef): RemoteRuntimeEntry {
        const registry = this.registry;
        if (!registry?.hasTargets()) {
            throw new RemoteRuntimeError("REMOTE_RUNTIME_UNAVAILABLE", "this session runs on a compute target that this worker does not have", { terminal: false });
        }
        if (!registry.getTarget(computeTarget.targetId)?.enabled) {
            throw new ComputeTargetError(`compute target ${computeTarget.targetId} is not an enabled compute target of this worker`);
        }
        const entry = this.bindings.get(sessionId);
        if (!entry) {
            throw new RemoteRuntimeError("REMOTE_RUNTIME_UNAVAILABLE", "this session runs on a compute target and no remote runtime is bound for it on this worker", { terminal: false });
        }
        if (entry.targetId !== computeTarget.targetId) {
            throw new RemoteRuntimeError("REMOTE_RUNTIME_REFUSED", "the remote runtime bound for this session was opened for another compute target");
        }
        return entry;
    }

    /**
     * The binding a session's turn runs on, checked against its config before any local effect: a session that names a compute target runs only on a bound
     * remote runtime (requireBinding), a session that names none is never offered one, and a remote runtime never takes a session workspace. Undefined for a
     * local session.
     */
    admit(sessionId: string, computeTarget: SessionComputeTargetRef | undefined, hasWorkspace: boolean): RemoteRuntimeEntry | undefined {
        const entry = computeTarget ? this.requireBinding(sessionId, computeTarget) : this.bindings.get(sessionId);
        if (entry && !computeTarget) {
            throw new RemoteRuntimeError("REMOTE_RUNTIME_REFUSED", "a remote runtime is bound for a session that names no compute target");
        }
        if (entry && hasWorkspace) {
            throw new RemoteRuntimeError("REMOTE_RUNTIME_REFUSED", "a session workspace is not available on a remote runtime");
        }
        return entry;
    }

    has(sessionId: string): boolean {
        return this.bindings.has(sessionId);
    }

    /** Whether `token` is still the session's binding: not released, and not cleared by a shutdown. */
    isBound(sessionId: string, token: RemoteRuntimeBindingToken): boolean {
        return this.bindings.get(sessionId)?.token === token;
    }

    /** True when the session had a binding or a grant. */
    holds(sessionId: string): boolean {
        return this.bindings.has(sessionId) || this.grants.has(sessionId);
    }

    /** End the binding `token` and its grant. When `token` is not the session's active binding, nothing changes and the answer is false. */
    detach(sessionId: string, token: RemoteRuntimeBindingToken): boolean {
        if (token === undefined || this.bindings.get(sessionId)?.token !== token) return false;
        this.end(sessionId);
        return true;
    }

    /** End the session's binding and grant, whichever turn bound it: the session is destroyed. Its client may then be bound again. */
    end(sessionId: string): void {
        const entry = this.bindings.get(sessionId);
        if (entry) this.boundClients.delete(entry.binding.client);
        this.bindings.delete(sessionId);
        this.grants.delete(sessionId);
    }

    /**
     * The model provider config a remote runtime gets: `{ provider }`, the session's provider with its credentials swapped for placeholders, and no other
     * field of `providerConfig`. Records the grant the request handler enforces, for the binding `token` only, and for `model` only: the model name the
     * worker resolved for the turn, which the runtime is created with and every request body must name. Refused for a retry when that binding is no
     * longer the session's (released, or cleared by a shutdown, while the turn was opening), and for good when the session names no model or its model has
     * no provider the worker can broker (a GitHub Copilot model, or a base URL that is not https or loopback).
     */
    grantModel(sessionId: string, token: RemoteRuntimeBindingToken, providerConfig: Record<string, any>, model: string): Record<string, any> {
        if (!this.isBound(sessionId, token)) throw remoteBindingEnded();
        if (typeof model !== "string" || !model) {
            throw new RemoteRuntimeError("REMOTE_RUNTIME_REFUSED", "the session names no model, so its remote runtime's model requests cannot be held to one");
        }
        const provider = providerConfig.provider as Record<string, any> | undefined;
        const redacted = provider ? redactProviderSecrets(provider, sessionId) : undefined;
        const grant = redacted ? remoteSessionGrant(provider!.baseUrl, redacted.secrets, { apiVersion: redacted.provider.azure?.apiVersion, model }) : null;
        if (!redacted || !grant) {
            throw new RemoteRuntimeError("REMOTE_RUNTIME_REFUSED", "the session's model has no model provider the worker can broker to a remote runtime (an https base URL is required)");
        }
        this.grants.set(sessionId, { token, grant: { ...grant, binding: token } });
        return { provider: redacted.provider };
    }

    /** Drop the session's grant when it was made for the binding `token`; a grant of another binding stays. */
    dropGrant(sessionId: string, token: RemoteRuntimeBindingToken): void {
        if (this.grants.get(sessionId)?.token === token) this.grants.delete(sessionId);
    }

    /** The grant a session's model requests may use now: the one made for its current binding. */
    private currentGrant(sessionId: string): RemoteSessionGrant | undefined {
        const entry = this.grants.get(sessionId);
        return entry && this.bindings.get(sessionId)?.token === entry.token ? entry.grant : undefined;
    }

    /**
     * The handler a remote client of the session `sessionId` must be created with: each model request is checked against that session's current grant
     * and gets the real credentials here. A handler serves one binding (the one it is pinned to, or else the one whose grant it first uses), so each binding needs
     * one of its own. With `options.requirePin` it serves nothing until it is pinned.
     */
    requestHandler(sessionId: string, toolCatalog: ConstructorParameters<typeof RemoteRuntimeRequestHandler>[2],
        options: ConstructorParameters<typeof RemoteRuntimeRequestHandler>[3] = {}): RemoteRuntimeRequestHandler {
        return new RemoteRuntimeRequestHandler(sessionId, (requested) => this.currentGrant(requested), toolCatalog, options);
    }

    /**
     * Drop the worker's folders from a turn's config: a remote runtime never receives a worker workspace, default folders or path, and is never
     * declared the workspace tools (the remote tool policy, remote-tool-policy.ts, refuses them as well).
     */
    static stripWorkerFolders(config: {
        workspace?: unknown; workspaceAttach?: unknown; workingDirectory?: unknown; workspaceCleared?: unknown;
        workspaceDefaults?: unknown; resolvedWorkspaceDefaults?: unknown; workspaceToolsBlocked?: boolean;
    }): void {
        delete config.workspace;
        delete config.workspaceAttach;
        delete config.workingDirectory;
        delete config.workspaceCleared;
        delete config.workspaceDefaults;
        delete config.resolvedWorkspaceDefaults;
        config.workspaceToolsBlocked = true;
    }

    /** Remove every MCP server from `servers`: on a remote runtime the CLI would start the worker's configured command on the remote host. Returns their names. */
    static excludeMcpServers(servers: Record<string, unknown>): string[] {
        const names = Object.keys(servers);
        for (const name of names) delete servers[name];
        return names;
    }

    /**
     * The last step before a native session is created or resumed on a remote runtime: no worker directory, skill directory or MCP server (also none inside
     * a custom agent), and no file hooks or ambient instruction files.
     */
    static isolateSessionConfig(sessionConfig: Record<string, any>): void {
        delete sessionConfig.workingDirectory;
        delete sessionConfig.additionalDirectories;
        delete sessionConfig.skillDirectories;
        delete sessionConfig.mcpServers;
        if (Array.isArray(sessionConfig.customAgents)) {
            sessionConfig.customAgents = sessionConfig.customAgents.map((agent: any) => {
                const { mcpServers: _omitted, ...rest } = agent ?? {};
                return rest;
            });
        }
        sessionConfig.enableFileHooks = false;
        sessionConfig.skipCustomInstructions = true;
    }

    /** A deleted session: the provider of its target is told, bounded so a provider that does not answer never holds the delete. */
    async releaseDeleted(sessionId: string, targetId: string): Promise<void> {
        if (!this.registry?.hasProviders()) return;
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
            this.registry.releaseSession({ sessionId, targetId, reason: "deleted" }),
            new Promise<void>((resolve) => {
                timer = setTimeout(() => {
                    console.warn(`[SessionManager] compute provider releaseSession timed out for ${sessionId}`);
                    resolve();
                }, PROVIDER_RELEASE_DEADLINE_MS);
                timer.unref?.();
            }),
        ]);
        if (timer) clearTimeout(timer);
    }

    /** Every binding and grant goes, so a later start never inherits one. */
    clear(): void {
        this.bindings.clear();
        this.grants.clear();
        this.boundClients.clear();
    }
}
