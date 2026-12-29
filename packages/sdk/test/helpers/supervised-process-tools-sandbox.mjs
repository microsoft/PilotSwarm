/**
 * Supervised local child-process ToolsSandboxProvider test fixture.
 *
 * This is a local test fixture for proving contract portability without remote
 * infrastructure, NOT a PilotSwarm session choice and NOT published by
 * pilotswarm-sdk. One local child process runs per allocationId; all job
 * process groups are supervised and torn down cleanly on cancel, session
 * release, resource release, or parent stdin close.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

import {
    TOOLS_SANDBOX_PROVIDER_ERROR_RETRYABLE,
    ToolsSandboxError,
    ToolsSandboxProviderError,
    assertCallRefMatchesHandle,
    canonicalizeJsonRfc8785,
    validateManagedCallEnvelope,
    validateToolsSandboxCatalog,
} from "../../dist/index.js";
import {
    STANDARD_LINUX_BUILTIN_FIXTURES,
    CODEX_LINUX_BUILTIN_FIXTURES,
    selectFixtureBuiltIns,
    computeFixtureFamiliesDigest,
} from "./tools-sandbox-builtin-fixtures.mjs";

const FIXTURE_EXTRA_BUILTINS = Object.freeze([
    {
        name: "web_fetch",
        description: "Fetch URL",
        inputSchema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
    },
]);

function stripUndefinedSchemaFields(value) {
    if (value === null || typeof value !== "object") return value;
    if (Array.isArray(value)) return value.map((item) => (item === undefined ? null : stripUndefinedSchemaFields(item)));
    const out = {};
    for (const [k, v] of Object.entries(value)) {
        if (v !== undefined) out[k] = stripUndefinedSchemaFields(v);
    }
    return out;
}

const HOLDER_SCRIPT = fileURLToPath(new URL("./supervised-process-tools-sandbox-holder.mjs", import.meta.url));

// S-M2 & S2-m2: Separate per-role supported tool maps with EXACT canonical RFC 8785
// schema verification by default (no wildcard `"object-schema"` acceptance).
// Holder fixture tools carry exact default schemas; real Copilot CLI built-ins lazily
// load their exact schemas from the installed Copilot CLI (`rpc.tools.list`) once per
// process so real SessionManager turns verify exact CLI schemas while invalid schemas
// (e.g. `bash` with `{ command: { type: "integer" } }`) are always rejected by default.
const DEFAULT_HOLDER_AGENT_SCHEMAS = Object.freeze({
    echo: canonicalizeJsonRfc8785({ type: "object" }),
    read_env: canonicalizeJsonRfc8785({ type: "object" }),
    append_counter: canonicalizeJsonRfc8785({ type: "object", properties: { tag: { type: "string" } } }),
    exit_code: canonicalizeJsonRfc8785({ type: "object", properties: { code: { type: "number" } } }),
    large_output: canonicalizeJsonRfc8785({ type: "object", properties: { bytes: { type: "number" }, fill: { type: "string" } } }),
    write_file: canonicalizeJsonRfc8785({ type: "object", properties: { sourceRef: { type: "string" }, relativePath: { type: "string" }, content: { type: "string" } } }),
    read_file: canonicalizeJsonRfc8785({ type: "object", properties: { sourceRef: { type: "string" }, relativePath: { type: "string" } } }),
    spawn_tree: canonicalizeJsonRfc8785({ type: "object" }),
    fail_after_start: canonicalizeJsonRfc8785({ type: "object" }),
});

const DEFAULT_AGENT_BUILTIN_NAMES = new Set([
    "bash",
    "list_bash",
    "read_bash",
    "stop_bash",
    "view",
    "edit",
    "create",
    "glob",
    "grep",
    "rg",
    "apply_patch",
    "git_apply_patch",
    "str_replace_editor",
    "sql",
    "session_store_sql",
    "web_fetch",
    "web_search",
    "semantic_code_search",
    "catalog_search",
]);

const DEFAULT_CONTROL_TOOL_SCHEMAS = Object.freeze({
    canvas_command: canonicalizeJsonRfc8785({ type: "object" }),
    workspace_git: canonicalizeJsonRfc8785({ type: "object" }),
});

/** @type {Promise<Map<string, Set<string>>> | null} */
let cachedCliBuiltInSchemasPromise = null;

/**
 * Lazily load the installed Copilot CLI's exact canonical built-in tool schemas
 * (both standard family `gpt-5.4` and codex family `gpt-5.3-codex`) once per process.
 */
async function loadDefaultCliBuiltInSchemas() {
    if (!cachedCliBuiltInSchemasPromise) {
        cachedCliBuiltInSchemasPromise = (async () => {
            /** @type {Map<string, Set<string>>} */
            const byName = new Map();
            const addCanonical = (name, raw) => {
                const canonical = canonicalizeJsonRfc8785(stripUndefinedSchemaFields(raw));
                let set = byName.get(name);
                if (!set) {
                    set = new Set();
                    byName.set(name, set);
                }
                set.add(canonical);
            };
            for (const desc of [...STANDARD_LINUX_BUILTIN_FIXTURES, ...CODEX_LINUX_BUILTIN_FIXTURES, ...FIXTURE_EXTRA_BUILTINS]) {
                addCanonical(desc.name, desc.inputSchema);
            }
            try {
                const { CopilotClient } = await import("@github/copilot-sdk");
                const client = new CopilotClient({ logLevel: "error" });
                await client.start();
                try {
                    for (const model of ["gpt-5.4", "gpt-5.3-codex"]) {
                        const listed = await client.rpc.tools.list({ model });
                        for (const t of listed?.tools ?? []) {
                            if (typeof t?.name !== "string" || !DEFAULT_AGENT_BUILTIN_NAMES.has(t.name)) continue;
                            const raw = t.parameters !== undefined && t.parameters !== null
                                ? t.parameters
                                : { type: "object", properties: {} };
                            addCanonical(t.name, raw);
                        }
                    }
                } finally {
                    await client.stop().catch(() => {});
                }
            } catch {
                // If Copilot CLI cannot start in an offline environment, exact fixture
                // descriptors above remain active so malformed schemas are still refused.
            }
            return byName;
        })();
    }
    return cachedCliBuiltInSchemasPromise;
}

function buildRoleSchemaMap(descriptorsOrNames, defaultExactMap, defaultBuiltinNames = null) {
    /** @type {Map<string, string | "cli-builtin" | "any-object">} */
    const map = new Map();
    if (Array.isArray(descriptorsOrNames)) {
        for (const entry of descriptorsOrNames) {
            if (typeof entry === "string") {
                map.set(entry, Object.hasOwn(defaultExactMap, entry)
                    ? defaultExactMap[entry]
                    : (defaultBuiltinNames?.has(entry) ? "cli-builtin" : canonicalizeJsonRfc8785({ type: "object" })));
            } else if (entry && typeof entry === "object" && typeof entry.name === "string") {
                const rawSchema = entry.inputSchema !== undefined
                    ? entry.inputSchema
                    : (entry.parameters !== undefined ? entry.parameters : null);
                map.set(entry.name, canonicalizeJsonRfc8785(stripUndefinedSchemaFields(rawSchema)));
            }
        }
        return map;
    }
    for (const [name, canonical] of Object.entries(defaultExactMap)) {
        map.set(name, canonical);
    }
    if (defaultBuiltinNames) {
        for (const name of defaultBuiltinNames) {
            if (!map.has(name)) map.set(name, "cli-builtin");
        }
    }
    return map;
}

function makeAbortError(message = "The operation was aborted.") {
    const err = new Error(message);
    err.name = "AbortError";
    return err;
}

function toPortableProviderError(errorPayload) {
    const rawCode = typeof errorPayload?.code === "string" ? errorPayload.code : "";
    const code = Object.hasOwn(TOOLS_SANDBOX_PROVIDER_ERROR_RETRYABLE, rawCode)
        ? rawCode
        : "PROVIDER_UNAVAILABLE";
    const retryable = TOOLS_SANDBOX_PROVIDER_ERROR_RETRYABLE[code];
    return new ToolsSandboxProviderError({
        code,
        retryable,
        message: typeof errorPayload?.message === "string" ? errorPayload.message : "holder error",
    });
}

function buildMinimalHolderEnv({
    allocationId,
    inlineMaxBytes,
    maxConcurrentPerChannel,
    killTimeoutMs,
    simulateUnconfirmedExit,
    workspaceDirs,
    confirmedExitedStartIds = [],
}) {
    const env = {
        PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
        HOME: process.env.HOME ?? "/tmp",
        TMPDIR: process.env.TMPDIR ?? "/tmp",
        TSBX_ALLOCATION_ID: allocationId,
        TSBX_INLINE_MAX_BYTES: String(inlineMaxBytes),
        TSBX_MAX_CONCURRENT: String(maxConcurrentPerChannel),
        TSBX_KILL_TIMEOUT_MS: String(killTimeoutMs),
        TSBX_SIMULATE_UNCONFIRMED_EXIT: simulateUnconfirmedExit ? "1" : "0",
        TSBX_WORKSPACE_DIRS: JSON.stringify(workspaceDirs),
        TSBX_CONFIRMED_EXITED_START_IDS: JSON.stringify(confirmedExitedStartIds),
    };
    return env;
}

class HolderClient {
    constructor(child, startId) {
        this.child = child;
        this.startId = startId;
        this.closed = false;
        this.restarting = false;
        this.pending = new Map();
        /** @type {Set<number>} */
        this.knownPgids = new Set();
        this.rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
        this.rl.on("line", (line) => {
            if (!line.trim()) return;
            let msg;
            try {
                msg = JSON.parse(line);
            } catch {
                return;
            }
            if (msg.event === "job_started" && typeof msg.pgid === "number" && msg.pgid > 0) {
                this.knownPgids.add(msg.pgid);
                return;
            }
            if (!msg.id) return;
            const waiter = this.pending.get(msg.id);
            if (!waiter) return;
            this.pending.delete(msg.id);
            if (msg.ok) {
                waiter.resolve(msg.value);
            } else {
                waiter.reject(toPortableProviderError(msg.error));
            }
        });
        this.exitPromise = new Promise((resolve) => {
            child.once("exit", () => {
                this.closed = true;
                this.rl.close();
                // D9-m2: A channel executor restart (simulateChannelRestart) rejects in-flight calls
                // with retryable PROVIDER_UNAVAILABLE, NEVER ALLOCATION_LOST (ALLOCATION_LOST is
                // reserved for confirmed allocation loss / simulateAllocationLoss).
                const code = this.restarting ? "PROVIDER_UNAVAILABLE" : "ALLOCATION_LOST";
                const message = this.restarting ? "supervised executor restarted" : "supervised holder exited";
                const retryable = this.restarting;
                for (const waiter of this.pending.values()) {
                    waiter.reject(new ToolsSandboxProviderError({
                        code,
                        message,
                        retryable,
                    }));
                }
                this.pending.clear();
                resolve();
            });
        });
    }

    request(payload, signal) {
        if (this.closed) {
            return Promise.reject(new ToolsSandboxProviderError({
                code: "ALLOCATION_LOST",
                message: "supervised holder is closed",
                retryable: false,
            }));
        }
        if (signal?.aborted) {
            return Promise.reject(makeAbortError());
        }
        const id = randomUUID();
        return new Promise((resolve, reject) => {
            const onAbort = () => {
                this.pending.delete(id);
                reject(makeAbortError());
            };
            if (signal) signal.addEventListener("abort", onAbort, { once: true });
            this.pending.set(id, {
                resolve: (value) => {
                    signal?.removeEventListener("abort", onAbort);
                    resolve(value);
                },
                reject: (err) => {
                    signal?.removeEventListener("abort", onAbort);
                    reject(err);
                },
            });
            this.child.stdin.write(JSON.stringify({ id, ...payload }) + "\n");
        });
    }

    _killKnownPgids() {
        for (const pgid of this.knownPgids) {
            try { process.kill(-pgid, "SIGKILL"); } catch { /* already dead */ }
            try { process.kill(pgid, "SIGKILL"); } catch { /* already dead */ }
        }
    }

    async stop({ force = false } = {}) {
        if (!this.closed) {
            if (force) {
                // NM3: Always terminate all spawned job groups BEFORE killing the holder so nothing leaks.
                this._killKnownPgids();
                await this.request({ op: "forceKillJobs" }).catch(() => {});
                this._killKnownPgids();
            } else {
                // Real release path: honors blockTermination / unproven-exit checks and throws RELEASE_UNCONFIRMED.
                await this.request({ op: "shutdown" });
            }
            try {
                this.child.kill("SIGKILL");
            } catch {
                // Already exited.
            }
        } else if (force) {
            this._killKnownPgids();
        }
        await this.exitPromise;
        if (force) {
            this._killKnownPgids();
            const deadline = Date.now() + 2_000;
            while (Date.now() < deadline) {
                let anyAlive = false;
                for (const pgid of this.knownPgids) {
                    try {
                        process.kill(-pgid, 0);
                        anyAlive = true;
                    } catch (err) {
                        if (err?.code === "EPERM") anyAlive = true;
                    }
                }
                if (!anyAlive) break;
                await new Promise((r) => setTimeout(r, 15));
            }
            this.knownPgids.clear();
        }
    }
}

async function spawnHolder(opts) {
    const child = spawn(process.execPath, [HOLDER_SCRIPT], {
        stdio: ["pipe", "pipe", "pipe"],
        env: buildMinimalHolderEnv(opts),
    });

    const startId = await new Promise((resolve, reject) => {
        let stderr = "";
        child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
        const onExit = (code) => reject(new Error(`holder exited early (${code}): ${stderr}`));
        child.once("exit", onExit);
        let buf = "";
        const onData = (chunk) => {
            buf += chunk.toString("utf8");
            const nl = buf.indexOf("\n");
            if (nl < 0) return;
            child.stdout.off("data", onData);
            child.off("exit", onExit);
            try {
                const msg = JSON.parse(buf.slice(0, nl));
                if (!msg?.ready || !msg?.startId) {
                    return reject(new Error(`unexpected holder handshake: ${buf.slice(0, nl)}`));
                }
                resolve(msg.startId);
            } catch (err) {
                reject(err);
            }
        };
        child.stdout.on("data", onData);
    });

    return new HolderClient(child, startId);
}

export class SupervisedProcessToolsSandboxProvider {
    constructor(options = {}) {
        this.id = options.id ?? "supervised-process";
        this.inlineMaxBytes = options.inlineMaxBytes ?? 1024;
        this.maxConcurrentPerChannel = options.maxConcurrentPerChannel ?? 4;
        this.killTimeoutMs = options.killTimeoutMs ?? 3_000;
        this.simulateUnconfirmedExit = Boolean(options.simulateUnconfirmedExit);
        this.workspaceDirs = options.workspaceDirs ?? {};
        // S-M2 & S2-m2: Separate per-role supported descriptor maps with exact canonical schema verification.
        this.supportedToolsByRole = {
            agent: buildRoleSchemaMap(
                options.supportedToolsByRole?.agent ?? options.supportedTools,
                DEFAULT_HOLDER_AGENT_SCHEMAS,
                DEFAULT_AGENT_BUILTIN_NAMES,
            ),
            control: buildRoleSchemaMap(
                options.supportedToolsByRole?.control,
                DEFAULT_CONTROL_TOOL_SCHEMAS,
                null,
            ),
        };
        if (Array.isArray(options.extraSupportedTools)) {
            for (const entry of options.extraSupportedTools) {
                if (typeof entry === "string") {
                    this.supportedToolsByRole.agent.set(entry, "any-object");
                } else if (entry && typeof entry === "object" && typeof entry.name === "string") {
                    this.supportedToolsByRole.agent.set(entry.name, canonicalizeJsonRfc8785(stripUndefinedSchemaFields(entry.inputSchema ?? null)));
                }
            }
        }
        // Honest advertisement (B4): unprivileged child processes without OS session/cgroup
        // confinement cannot guarantee supervision of arbitrary setsid detached descendants.
        this.profiles = options.profiles ?? [
            {
                profileId: "proc-runtime24",
                revision: "r1",
                label: "Local Process Fixture",
                accessSummary: "Authorized local directories",
                modes: ["dedicated", "shared"],
                available: true,
                programs: ["runtime"],
                supportsBackground: false,
                whenToChoose: "For builds and tests in a repository.",
                whatToExpect: ["The first command takes about 5 seconds.", "Your folders stay. Everything else is gone after a stop."],
            },
        ];
        /** @type {Map<string, Promise<HolderClient>>} */
        this._holders = new Map();
        /** @type {Map<string, { digest: string, leaseEpoch: number }>} */
        this._pinnedCatalogDigest = new Map();
        /** @type {Set<string>} */
        this._closedAllocations = new Set();
        /** @type {Set<string>} */
        this._unconfirmedAllocations = new Set();
        /** @type {Set<string>} */
        this._blockedTerminations = new Set();
        /** @type {Set<string>} */
        this._closedLifetimes = new Set();
        /** @type {Map<string, string>} */
        this._expectedWorkspaceRevisions = new Map();
        /** @type {Map<string, Set<string>>} */
        this._confirmedExitedStartsByAlloc = new Map();
    }

    async setBlockTermination(allocationId, blocked) {
        if (blocked) this._blockedTerminations.add(allocationId);
        else this._blockedTerminations.delete(allocationId);
        const pending = this._holders.get(allocationId);
        if (pending) {
            const client = await pending.catch(() => null);
            if (client && !client.closed) {
                await client.request({ op: "setBlockTermination", blocked: Boolean(blocked) });
            }
        }
    }

    _lifetimeKey(allocationId, member) {
        return `${allocationId}\0${member.sessionId}\0${member.lifetimeId}`;
    }

    setExpectedWorkspaceRevision(workspaceRef, revision) {
        if (revision === null || revision === undefined) {
            this._expectedWorkspaceRevisions.delete(workspaceRef);
        } else {
            this._expectedWorkspaceRevisions.set(workspaceRef, revision);
        }
    }

    async listProfiles() {
        return this.profiles.map((p) => ({ ...p, modes: [...p.modes], programs: [...p.programs] }));
    }

    async getExecutorCapabilities(request) {
        const tools = [...this.supportedToolsByRole.agent.keys()];
        const standardBuiltIns = selectFixtureBuiltIns(tools, "standard", FIXTURE_EXTRA_BUILTINS);
        const codexBuiltIns = selectFixtureBuiltIns(tools, "codex", FIXTURE_EXTRA_BUILTINS);
        const builtInToolsDigest = computeFixtureFamiliesDigest(standardBuiltIns, codexBuiltIns);
        const family = request?.toolFamily;
        return {
            tools,
            ...(family ? { builtInTools: family === "codex" ? codexBuiltIns : standardBuiltIns } : {}),
            builtInToolsDigest,
            sandboxOs: "linux",
            mcpServers: [],
            supportsScripts: false,
        };
    }

    async _ensureHolder(allocationId) {
        if (this._closedAllocations.has(allocationId)) {
            throw new ToolsSandboxProviderError({
                code: "ALLOCATION_LOST",
                retryable: false,
                message: `allocation ${allocationId} is permanently closed`,
            });
        }
        let pending = this._holders.get(allocationId);
        if (!pending) {
            pending = spawnHolder({
                allocationId,
                inlineMaxBytes: this.inlineMaxBytes,
                maxConcurrentPerChannel: this.maxConcurrentPerChannel,
                killTimeoutMs: this.killTimeoutMs,
                simulateUnconfirmedExit: this.simulateUnconfirmedExit || this._blockedTerminations.has(allocationId),
                workspaceDirs: this.workspaceDirs,
            });
            this._holders.set(allocationId, pending);
        }
        const client = await pending;
        if (this._closedAllocations.has(allocationId)) {
            await client.stop({ force: true });
            throw new ToolsSandboxProviderError({
                code: "ALLOCATION_LOST",
                retryable: false,
                message: `allocation ${allocationId} was closed during acquisition`,
            });
        }
        return client;
    }

    async acquire(request) {
        if (!request?.binding || request.binding.providerId !== this.id) {
            throw new ToolsSandboxError({
                code: "SANDBOX_BINDING_MISSING",
                retryable: false,
                message: `managed provider "${this.id}" requires a matching non-null ToolsSandboxBinding`,
            });
        }
        const intent = request.intent ?? "invoke";
        if (intent !== "invoke" && intent !== "reconcile") {
            throw new ToolsSandboxError({
                code: "INVALID_INPUT",
                retryable: false,
                message: `Unsupported acquire intent "${String(intent)}"; expected "invoke" or "reconcile".`,
            });
        }
        const { binding, member, workspace, signal } = request;
        if (signal?.aborted) {
            throw new ToolsSandboxProviderError({
                code: "PROVIDER_UNAVAILABLE",
                retryable: true,
                message: "aborted before the call",
            });
        }
        if (this._closedAllocations.has(binding.allocationId)) {
            throw new ToolsSandboxProviderError({
                code: "ALLOCATION_LOST",
                retryable: false,
                message: `allocation ${binding.allocationId} is lost or closed`,
            });
        }
        if (this._closedLifetimes.has(this._lifetimeKey(binding.allocationId, member))) {
            throw new ToolsSandboxProviderError({
                code: "STALE_EPOCH",
                retryable: false,
                message: `member lifetime ${member.lifetimeId} was permanently closed`,
            });
        }
        const profile = this.profiles.find(
            (p) => p.profileId === binding.profileId && p.revision === binding.profileRevision && p.available,
        );
        if (!profile) {
            throw new ToolsSandboxProviderError({
                code: "PROFILE_UNAVAILABLE",
                retryable: false,
                message: `profile ${binding.profileId}@${binding.profileRevision} unavailable`,
            });
        }
        // S-M2: Pin per member channel (allocationId, sessionId, lifetimeId, role) so Shared sandbox
        // members on different models/grants never collide or overwrite each other's pin.
        const pinKey = `${binding.allocationId}\0${member.sessionId}\0${member.lifetimeId}\0${member.role}`;
        const pinned = this._pinnedCatalogDigest.get(pinKey);

        if (intent === "reconcile") {
            // Reconcile intent: NEVER create compute, NEVER compare/pin/switch catalog.
            // Authenticate member, enforce lease-epoch fence, and return handle allowing lookup/cancel/readOutput only.
            const existingPending = this._holders.get(binding.allocationId);
            if (!existingPending) {
                throw new ToolsSandboxProviderError({
                    code: "ALLOCATION_LOST",
                    retryable: false,
                    message: `allocation ${binding.allocationId} does not exist (reconcile never creates compute)`,
                });
            }
            if (pinned !== undefined && typeof member.leaseEpoch === "number" && member.leaseEpoch < pinned.leaseEpoch) {
                throw new ToolsSandboxProviderError({
                    code: "STALE_EPOCH",
                    retryable: false,
                    message: `reconcile leaseEpoch ${member.leaseEpoch} is stale (< ${pinned.leaseEpoch})`,
                });
            }
            const client = await existingPending;
            if (client.closed || this._closedAllocations.has(binding.allocationId)) {
                throw new ToolsSandboxProviderError({
                    code: "ALLOCATION_LOST",
                    retryable: false,
                    message: `allocation ${binding.allocationId} is lost`,
                });
            }
            if (this._closedLifetimes.has(this._lifetimeKey(binding.allocationId, member))) {
                throw new ToolsSandboxProviderError({
                    code: "STALE_EPOCH",
                    retryable: false,
                    message: `member lifetime ${member.lifetimeId} was closed during reconcile acquisition`,
                });
            }
            const acquired = await client.request({ op: "acquire", member }, signal);
            if (pinned !== undefined && typeof member.leaseEpoch === "number" && member.leaseEpoch > pinned.leaseEpoch) {
                this._pinnedCatalogDigest.set(pinKey, {
                    digest: pinned.digest,
                    leaseEpoch: member.leaseEpoch,
                });
            }
            const capturedStartId = acquired.startId;
            const capturedMember = { ...member };
            const allocationId = binding.allocationId;
            const handleMeta = { startId: capturedStartId };

            const getLiveReconcileClient = async () => {
                if (this._closedAllocations.has(allocationId)) {
                    throw new ToolsSandboxProviderError({
                        code: "ALLOCATION_LOST",
                        retryable: false,
                        message: `allocation ${allocationId} is lost`,
                    });
                }
                if (this._closedLifetimes.has(this._lifetimeKey(allocationId, capturedMember))) {
                    throw new ToolsSandboxProviderError({
                        code: "STALE_EPOCH",
                        retryable: false,
                        message: `member lifetime ${capturedMember.lifetimeId} was closed`,
                    });
                }
                const curPending = this._holders.get(allocationId);
                if (!curPending) {
                    throw new ToolsSandboxProviderError({
                        code: "ALLOCATION_LOST",
                        retryable: false,
                        message: `allocation ${allocationId} has no live holder`,
                    });
                }
                const live = await curPending;
                if (live.closed) {
                    throw new ToolsSandboxProviderError({
                        code: "ALLOCATION_LOST",
                        retryable: false,
                        message: `allocation ${allocationId} holder exited`,
                    });
                }
                return live;
            };

            const reconcileSandbox = {
                async invoke() {
                    throw new ToolsSandboxError({
                        code: "INVALID_INPUT",
                        retryable: false,
                        message: "invoke() is not permitted on a reconcile-intent ToolsSandboxManaged handle.",
                    });
                },
                async lookup(ref, callSignal) {
                    const live = await getLiveReconcileClient();
                    assertCallRefMatchesHandle(ref, binding, capturedMember, handleMeta, { mode: "lookup" });
                    return live.request({ op: "lookup", member: capturedMember, startId: capturedStartId, ref }, callSignal);
                },
                async cancel(ref, callSignal) {
                    const live = await getLiveReconcileClient();
                    assertCallRefMatchesHandle(ref, binding, capturedMember, handleMeta, { mode: "cancel" });
                    await live.request({ op: "cancel", member: capturedMember, startId: capturedStartId, ref }, callSignal);
                },
                async readOutput(handle, offset, limit, callSignal) {
                    const live = await getLiveReconcileClient();
                    const res = await live.request({ op: "readOutput", member: capturedMember, startId: capturedStartId, handle, offset, limit }, callSignal);
                    return Uint8Array.from(Buffer.from(res.base64, "base64"));
                },
            };

            return {
                kind: "managed",
                sandbox: reconcileSandbox,
                startId: capturedStartId,
                workspaceRevision: workspace ? workspace.revision : null,
                catalogDigest: pinned?.digest ?? null,
            };
        }

        // E1 + catalog.tools: Validate catalog.ref, catalog.digest, and optional catalog.tools
        // (including computeToolsSandboxCatalogDigest(tools) === digest) on invoke acquires.
        // m2: Reconcile acquires return above and never validate the caller's catalog.
        const catalog = validateToolsSandboxCatalog(request.catalog);

        if (catalog.tools !== undefined) {
            const roleMap = member.role === "control"
                ? this.supportedToolsByRole.control
                : this.supportedToolsByRole.agent;
            const needsCliSchemas = catalog.tools.some((t) => roleMap.get(t.name) === "cli-builtin");
            const cliSchemas = needsCliSchemas ? await loadDefaultCliBuiltInSchemas() : null;
            const unsupported = [];
            const schemaMismatched = [];
            for (const t of catalog.tools) {
                if (!roleMap.has(t.name)) {
                    unsupported.push(t.name);
                    continue;
                }
                const expected = roleMap.get(t.name);
                const actualCanonical = canonicalizeJsonRfc8785(t.inputSchema);
                if (expected === "cli-builtin") {
                    const allowedSet = cliSchemas?.get(t.name);
                    if (!allowedSet || !allowedSet.has(actualCanonical)) {
                        schemaMismatched.push(t.name);
                    }
                } else if (expected === "any-object") {
                    const isObjSchema = Boolean(
                        t.inputSchema
                        && typeof t.inputSchema === "object"
                        && !Array.isArray(t.inputSchema)
                        && t.inputSchema.type === "object",
                    );
                    if (!isObjSchema) schemaMismatched.push(t.name);
                } else if (actualCanonical !== expected) {
                    schemaMismatched.push(t.name);
                }
            }
            if (unsupported.length > 0) {
                throw new ToolsSandboxProviderError({
                    code: "CATALOG_MISMATCH",
                    retryable: false,
                    message: `Requested ${member.role} catalog contains unsupported tool(s): ${unsupported.join(", ")}`,
                });
            }
            if (schemaMismatched.length > 0) {
                throw new ToolsSandboxProviderError({
                    code: "CATALOG_MISMATCH",
                    retryable: false,
                    message: `Requested ${member.role} catalog has schema mismatch on tool(s): ${schemaMismatched.join(", ")}`,
                });
            }
        }
        if (pinned !== undefined && pinned.digest !== catalog.digest) {
            const canAdvanceCatalog = catalog.tools !== undefined
                && typeof member.leaseEpoch === "number"
                && member.leaseEpoch > pinned.leaseEpoch;
            if (!canAdvanceCatalog) {
                throw new ToolsSandboxProviderError({
                    code: "CATALOG_MISMATCH",
                    retryable: false,
                    message: `catalog digest ${catalog.digest} does not match pinned ${pinned.digest}`,
                });
            }
        }
        if (workspace) {
            const expectedRev = this._expectedWorkspaceRevisions.get(workspace.workspaceRef);
            if (expectedRev !== undefined && expectedRev !== workspace.revision) {
                throw new ToolsSandboxProviderError({
                    code: "WORKSPACE_UNAVAILABLE",
                    retryable: true,
                    message: `workspace ${workspace.workspaceRef} revision mismatch`,
                });
            }
        }

        const client = await this._ensureHolder(binding.allocationId);
        if (this._closedLifetimes.has(this._lifetimeKey(binding.allocationId, member))) {
            throw new ToolsSandboxProviderError({
                code: "STALE_EPOCH",
                retryable: false,
                message: `member lifetime ${member.lifetimeId} was closed during acquisition`,
            });
        }
        if (pinned === undefined || (pinned.digest !== catalog.digest && member.leaseEpoch > pinned.leaseEpoch)) {
            this._pinnedCatalogDigest.set(pinKey, {
                digest: catalog.digest,
                leaseEpoch: typeof member.leaseEpoch === "number" ? member.leaseEpoch : 0,
            });
        }
        const acquired = await client.request({ op: "acquire", member }, signal);
        const capturedStartId = acquired.startId;
        const capturedMember = { ...member };
        const capturedBinding = { ...binding };
        const allocationId = binding.allocationId;
        const handleMeta = { startId: capturedStartId };

        const getLiveClientForHandle = async () => {
            if (this._closedAllocations.has(allocationId)) {
                throw new ToolsSandboxProviderError({
                    code: "ALLOCATION_LOST",
                    retryable: false,
                    message: `allocation ${allocationId} is lost`,
                });
            }
            if (this._closedLifetimes.has(this._lifetimeKey(allocationId, capturedMember))) {
                throw new ToolsSandboxProviderError({
                    code: "STALE_EPOCH",
                    retryable: false,
                    message: `member lifetime ${capturedMember.lifetimeId} was closed`,
                });
            }
            const currentPending = this._holders.get(allocationId);
            if (!currentPending) {
                throw new ToolsSandboxProviderError({
                    code: "ALLOCATION_LOST",
                    retryable: false,
                    message: `allocation ${allocationId} is lost`,
                });
            }
            const current = await currentPending;
            if (current.startId !== capturedStartId) {
                throw new ToolsSandboxProviderError({
                    code: "START_CHANGED",
                    retryable: false,
                    message: `executor restarted (${capturedStartId} -> ${current.startId})`,
                });
            }
            return current;
        };

        const sandbox = {
            invoke: async (call, callSignal) => {
                validateManagedCallEnvelope(call);
                assertCallRefMatchesHandle(call.ref, capturedBinding, capturedMember, handleMeta, { mode: "invoke" });
                const live = await getLiveClientForHandle();
                return live.request({
                    op: "invoke",
                    member: capturedMember,
                    startId: capturedStartId,
                    call,
                }, callSignal);
            },
            lookup: async (ref, callSignal) => {
                assertCallRefMatchesHandle(ref, capturedBinding, capturedMember, handleMeta, { mode: "lookup" });
                const live = await getLiveClientForHandle();
                return live.request({
                    op: "lookup",
                    member: capturedMember,
                    startId: capturedStartId,
                    ref,
                }, callSignal);
            },
            cancel: async (ref, callSignal) => {
                assertCallRefMatchesHandle(ref, capturedBinding, capturedMember, handleMeta, { mode: "cancel" });
                const live = await getLiveClientForHandle();
                await live.request({
                    op: "cancel",
                    member: capturedMember,
                    startId: capturedStartId,
                    ref,
                }, callSignal);
            },
            readOutput: async (handle, offset, limit, callSignal) => {
                const live = await getLiveClientForHandle();
                const res = await live.request({
                    op: "readOutput",
                    member: capturedMember,
                    startId: capturedStartId,
                    handle,
                    offset,
                    limit,
                }, callSignal);
                return new Uint8Array(Buffer.from(res.base64, "base64"));
            },
        };

        return {
            kind: "managed",
            sandbox,
            startId: capturedStartId,
            workspaceRevision: workspace ? workspace.revision : null,
            catalogDigest: catalog.digest,
        };
    }

    async sessionDehydrated() {
        // Notification only: preserves compute, startId, and running jobs.
    }

    async sessionRehydrated() {
        // Notification only: preserves compute, startId, and running jobs.
    }

    async releaseSession(request) {
        if (!request.binding) return;
        // M2: Permanently close this (allocationId, sessionId, lifetimeId) even if never acquired.
        this._closedLifetimes.add(this._lifetimeKey(request.binding.allocationId, request.member));
        const pending = this._holders.get(request.binding.allocationId);
        if (!pending) return;
        const client = await pending.catch(() => null);
        if (!client || client.closed) return;
        await client.request({ op: "releaseSession", member: request.member });
    }

    async release() {
        // It keeps nothing between two starts.
    }

    async stop(request) {
        // Close allocationId against new acquires immediately, but retain the
        // holder and unconfirmed marker until its stop() PROVES termination (B4).
        const allocationId = request.binding.allocationId;
        this._closedAllocations.add(allocationId);
        const pending = this._holders.get(allocationId);
        if (pending) {
            this._unconfirmedAllocations.add(allocationId);
            const client = await pending.catch(() => null);
            if (client) {
                await client.stop();
            }
            // Only remove after stop() succeeded and confirmed group exit.
            this._holders.delete(allocationId);
            this._unconfirmedAllocations.delete(allocationId);
        } else if (this._unconfirmedAllocations.has(allocationId)) {
            throw new ToolsSandboxProviderError({
                code: "RELEASE_UNCONFIRMED",
                retryable: true,
                message: `termination of allocation ${allocationId} remains unconfirmed`,
            });
        }
    }

    async _observeJob(jobTag) {
        for (const pending of this._holders.values()) {
            const client = await pending.catch(() => null);
            if (!client || client.closed) continue;
            const res = await client.request({ op: "observe", jobTag }).catch(() => null);
            if (res && (res.started || res.alive)) return res;
        }
        return { started: false, alive: false };
    }

    async observeJobStarted(jobTag) {
        const res = await this._observeJob(jobTag);
        return Boolean(res.started);
    }

    async observeJobTreeAlive(jobTag) {
        const res = await this._observeJob(jobTag);
        return Boolean(res.alive);
    }

    async observeJobPgidForTest(jobTag) {
        const res = await this._observeJob(jobTag);
        return typeof res.pgid === "number" ? res.pgid : null;
    }

    async closeHolderStdinForTest(allocationId) {
        const pending = this._holders.get(allocationId);
        if (!pending) return;
        const client = await pending.catch(() => null);
        if (!client || client.closed) return;
        client.child.stdin.end();
        await client.exitPromise;
    }

    async simulateChannelRestart(allocationId, opts = {}) {
        if (this._closedAllocations.has(allocationId)) return;
        const confirmPriorStartsExited = opts?.confirmPriorStartsExited === true;
        const oldPending = this._holders.get(allocationId);
        if (oldPending) {
            const oldClient = await oldPending.catch(() => null);
            if (oldClient) {
                oldClient.restarting = true;
                const priorStartId = oldClient.startId;
                if (confirmPriorStartsExited) {
                    // Kill and verify every process group exited BEFORE recording priorStartId as confirmed exited.
                    await oldClient.stop();
                    let set = this._confirmedExitedStartsByAlloc.get(allocationId);
                    if (!set) {
                        set = new Set();
                        this._confirmedExitedStartsByAlloc.set(allocationId, set);
                    }
                    set.add(priorStartId);
                } else {
                    await oldClient.stop({ force: true });
                }
            }
        }
        const confirmedExitedStartIds = [...(this._confirmedExitedStartsByAlloc.get(allocationId) ?? [])];
        const replacement = spawnHolder({
            allocationId,
            inlineMaxBytes: this.inlineMaxBytes,
            maxConcurrentPerChannel: this.maxConcurrentPerChannel,
            killTimeoutMs: this.killTimeoutMs,
            simulateUnconfirmedExit: this.simulateUnconfirmedExit,
            workspaceDirs: this.workspaceDirs,
            confirmedExitedStartIds,
        });
        this._holders.set(allocationId, replacement);
        await replacement;
    }

    async simulateAllocationLoss(allocationId) {
        this._closedAllocations.add(allocationId);
        const pending = this._holders.get(allocationId);
        this._holders.delete(allocationId);
        if (pending) {
            const client = await pending.catch(() => null);
            if (client) await client.stop({ force: true });
        }
    }

    async shutdownAll() {
        const entries = [...this._holders.entries()];
        this._holders.clear();
        for (const [id, pending] of entries) {
            this._closedAllocations.add(id);
            const client = await pending.catch(() => null);
            if (client) await client.stop({ force: true });
        }
    }
}
