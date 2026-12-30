/**
 * A Worker of a scenario stack in a process of its own, so that a test can kill it with SIGKILL. The sandboxes, the folders
 * and the scripted model stay in the test process, as they outlive a Worker in real life. The Worker reaches them by messages.
 */
import { fork } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const PROVIDER = ["listProfiles", "getExecutorCapabilities", "acquire", "releaseSession", "stop", "release"];
const describeError = ({ name, message, code, retryable, retryAfterMs }) => ({ name, message, code, retryable, retryAfterMs });

/** Starts the process. `kill()` is a SIGKILL: the Worker writes, releases and says nothing any more. */
export async function forkScenarioWorker(stack, workerNodeId) {
    const { store, duroxideSchema, cmsSchema, factsSchema, sessionStateDir, modelProvidersPath, workspaceRoots } = stack.worker.config;
    const targets = new Map([["provider", stack.provider], ["workspace", stack.workspaceProvider]]);
    const aborts = new Map();
    const child = fork(SELF, ["worker"], { serialization: "advanced", stdio: ["ignore", "ignore", "inherit", "ipc"],
        env: { ...process.env, PILOTSWARM_WORKER_LOCK_TIMEOUT_MS: "2000" } });
    const exited = new Promise((done) => child.once("exit", done));
    const send = (message) => { if (child.connected) child.send(message, () => {}); };
    /** The Worker sends the number of a signal in its place. */
    const withSignals = (value) => {
        if (value?.$signal === undefined) return value && typeof value === "object" && value.signal?.$signal !== undefined ? { ...value, signal: withSignals(value.signal) } : value;
        const controller = aborts.get(value.$signal) ?? new AbortController();
        aborts.set(value.$signal, controller);
        if (value.aborted) controller.abort();
        return controller.signal;
    };
    const ready = new Promise((resolve, reject) => {
        child.once("exit", (code, signal) => reject(new Error(`the Worker process ended: ${code ?? signal}`)));
        child.on("message", async (message) => {
            if (message.ready) return resolve();
            if (message.abort !== undefined) return aborts.get(message.abort)?.abort();
            const { id, target, method, args } = message;
            try {
                let result = await targets.get(target)[method](...args.map(withSignals));
                if (target === "provider" && method === "acquire") {
                    const { sandbox, ...handle } = result;
                    targets.set(`sandbox-${id}`, sandbox);
                    result = { ...handle, sandbox: { target: `sandbox-${id}`, methods: Object.keys(sandbox) } };
                }
                send({ id, result });
            } catch (error) {
                send({ id, error: describeError(error) });
            }
        });
    });
    send({ config: { store, duroxideSchema, cmsSchema, factsSchema, sessionStateDir, modelProvidersPath, workspaceRoots, workerNodeId, disableManagementAgents: true, logLevel: "error" },
        artifactDir: path.join(stack.tmpRoot, "artifacts"), providerId: stack.provider.id,
        workspaceMethods: ["listRoots", "ensureAttached", "release", "defaultFolders", "retainForSandbox", "describeForSandbox", "releaseSandbox"].filter((name) => typeof stack.workspaceProvider[name] === "function") });
    await ready;
    return { workerNodeId, kill: () => { child.kill("SIGKILL"); return exited; } };
}

async function runWorker({ config, artifactDir, providerId, workspaceMethods }) {
    const { FilesystemArtifactStore, PilotSwarmWorker, ToolsSandboxError, ToolsSandboxProviderError } = await import("../../dist/index.js");
    const waiting = new Map();
    let next = 0;
    process.on("message", ({ id, result, error }) => {
        const { resolve, reject } = waiting.get(id) ?? {};
        waiting.delete(id);
        if (!error) return resolve?.(result);
        const Kind = { ToolsSandboxProviderError, ToolsSandboxError }[error.name];
        reject?.(Kind ? new Kind(error) : Object.assign(new Error(error.message), { code: error.code }));
    });
    const sendSignal = (signal) => {
        const number = ++next;
        signal.addEventListener("abort", () => process.send({ abort: number }), { once: true });
        return { $signal: number, aborted: signal.aborted };
    };
    const plain = (value) => value instanceof AbortSignal ? sendSignal(value) : value?.signal instanceof AbortSignal ? { ...value, signal: sendSignal(value.signal) } : value;
    const remote = (target, methods) => Object.fromEntries(methods.map((method) => [method, (...args) => new Promise((resolve, reject) => {
        const id = ++next;
        waiting.set(id, { resolve, reject });
        process.send({ id, target, method, args: args.map(plain) });
    })]));
    const provider = remote("provider", PROVIDER);
    const acquire = provider.acquire;
    provider.acquire = async (request) => {
        const { sandbox, ...handle } = await acquire(request);
        return { ...handle, sandbox: remote(sandbox.target, sandbox.methods) };
    };
    const worker = new PilotSwarmWorker({ ...config, artifactStore: new FilesystemArtifactStore(artifactDir),
        workspaceProvider: remote("workspace", workspaceMethods), toolsSandboxProviders: [{ id: providerId, ...provider }] });
    await worker.start();
    process.send({ ready: true });
}

if (process.argv[2] === "worker" && process.send) {
    process.once("disconnect", () => process.exit(0));
    process.once("message", (message) => runWorker(message).catch((error) => { console.error(error); process.exit(1); }));
}
