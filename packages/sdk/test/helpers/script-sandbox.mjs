/**
 * The part of a sandbox that runs Workflow scripts, for tests: real Node processes on this machine, without a wall. It
 * follows the messages of docs/sandboxes/provider-reference.md ("Workflow scripts") and refuses each message
 * that breaks a rule. test/unit/workflow-script-in-sandbox.test.mjs runs fixtures/script-messages.examples.json against it.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { ToolsSandboxProviderError, ToolsSandboxError } from "../../dist/tools-sandbox.js";

const refuse = (code, message, retryable = false) => code === "INVALID_INPUT" || code === "FORBIDDEN"
    ? new ToolsSandboxError({ code, message, retryable }) : new ToolsSandboxProviderError({ code, message, retryable });
const MiB = 1024 * 1024;
const text = value => Buffer.from(value, "base64").toString("utf8");
const tail = (kept, chunk, limit) => Buffer.concat([kept, chunk]).subarray(-limit);

export class ScriptHost {
    constructor({ places = 16, silenceMs = 60_000 } = {}) {
        Object.assign(this, { places, silenceMs, epoch: 0, scripts: new Map(), refusedMessages: [] });
    }

    /** The long call. It is answered when the script is gone. */
    invoke(call) {
        const { ref } = call;
        if (ref.member.leaseEpoch < this.epoch) return Promise.reject(refuse("STALE_EPOCH", "Another worker has the channel."));
        if (Object.keys(call.arguments).length > 0) return Promise.reject(refuse("INVALID_INPUT", "The call has no arguments."));
        if (this.scripts.has(ref.callId)) return Promise.reject(refuse("CALL_CONFLICT", "This call ran before."));
        const live = [...this.scripts.values()].filter(script => script.state !== "ended").length;
        if (live >= this.places) return Promise.reject(refuse("SANDBOX_BUSY", `${this.places} scripts run in this sandbox already.`, true));
        const script = { ref, state: "reserved", requests: [], open: new Map(), lastId: 0, waiting: null, end: null, killed: null,
            stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), stderrBytes: 0, pipe: Buffer.alloc(0) };
        this.scripts.set(ref.callId, script);
        const answer = new Promise((resolve, reject) => { script.settle = { resolve, reject }; });
        answer.catch(() => {});
        script.answered = answer;
        this.#listen(script);
        return answer;
    }

    #listen(script) {
        clearTimeout(script.silence);
        if (script.state !== "ended") script.silence = setTimeout(() => this.#kill(script, "silence"), this.silenceMs);
    }

    /** From now on nobody exchanges with the scripts that live. Returns when each of them ended by the silence. */
    async hearNothing(silenceMs) {
        this.silenceMs = silenceMs;
        const live = [...this.scripts.values()].filter(script => script.state !== "ended");
        for (const script of live) this.#listen(script);
        await Promise.allSettled(live.map(script => script.answered));
    }

    #wake(script) {
        const waiting = script.waiting;
        script.waiting = null;
        waiting?.();
    }

    #finish(script, ended, exitCode, stderr) {
        if (script.state === "ended") return;
        script.state = "ended";
        clearTimeout(script.silence);
        script.server?.close();
        script.server?.closeAllConnections();
        if (script.dir) fs.rmSync(script.dir, { recursive: true, force: true });
        if (script.killed) script.requests.length = 0;
        this.#wake(script);
        if (script.killed === "takeover") script.settle.reject(refuse("STALE_EPOCH", "Another worker has the channel."));
        else script.settle.resolve({ ended: script.killed ?? ended, exitCode: script.killed ? null : exitCode, stdoutTail: script.stdout.toString(),
            stderrTail: stderr ?? script.stderr.toString(), stderrCut: script.stderrBytes > 16 * 1024, failurePipe: script.pipe.toString() });
        script.gone?.();
    }

    async #kill(script, why) {
        if (script.state === "ended") return;
        script.killed ??= why;
        if (!script.child) return this.#finish(script, why, null);
        const gone = new Promise(resolve => { script.gone = resolve; });
        try { process.kill(-script.child.pid, "SIGKILL"); } catch { /* it ends now */ }
        await gone;
    }

    async exchange({ ref, start, answer, waitMs = 0 }) {
        const invalid = message => {
            this.refusedMessages.push(message);
            return refuse("INVALID_INPUT", message);
        };
        if (ref.member.leaseEpoch < this.epoch) throw refuse("STALE_EPOCH", "Another worker has the channel.");
        const script = this.scripts.get(ref.callId);
        if (!script) return { state: "unknown" };
        if (JSON.stringify(ref) !== JSON.stringify(script.ref)) throw refuse("CALL_CONFLICT", "This is not the ref of the call.");
        if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > 10_000) throw invalid("waitMs");
        if (start && script.state !== "reserved") throw refuse("CALL_CONFLICT", "The script has its start already.");
        if (start) {
            for (const [name, value] of Object.entries(start.env)) {
                if (!name.startsWith("PILOTSWARM_WORKFLOW_") || /_(ENDPOINT|TOKEN)$/.test(name) || value.length > 1_024) throw invalid(`env ${name}`);
            }
            if (Buffer.byteLength(text(start.code)) + Buffer.byteLength(text(start.stdin)) > 2_228_224) throw invalid("start is too long");
        }
        if (answer) {
            const reply = script.open.get(answer.id);
            if (!reply || !(answer.status >= 200 && answer.status <= 599) || Buffer.byteLength(text(answer.body)) > MiB + 4_096) throw invalid("answer");
            script.open.delete(answer.id);
            reply(answer.status, text(answer.body));
        }
        this.#listen(script);
        if (start) await this.#start(script, start);
        this.#wake(script);
        if (script.state === "running" && script.requests.length === 0 && waitMs > 0) {
            await new Promise(resolve => {
                const timer = setTimeout(resolve, waitMs);
                script.waiting = () => { clearTimeout(timer); resolve(); };
            });
            if (ref.member.leaseEpoch < this.epoch) throw refuse("STALE_EPOCH", "Another worker has the channel.");
        }
        const request = script.requests.shift();
        return { state: script.state === "ended" && request ? "running" : script.state, ...(request ? { request } : {}) };
    }

    async #start(script, { code, stdin, env }) {
        const token = randomBytes(16).toString("hex");
        script.state = "running";
        script.server = http.createServer(async (req, res) => {
            const reply = (status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(body); };
            const own = (status, error) => reply(status, JSON.stringify({ ok: false, error }));
            if (req.method !== "POST" || req.headers.authorization !== `Bearer ${token}`) return own(403, "forbidden");
            if (req.url !== "/tool" && req.url !== "/result") return own(404, "unknown route");
            const chunks = [];
            for await (const chunk of req) chunks.push(chunk);
            const body = Buffer.concat(chunks);
            if (body.length > MiB) return own(400, "the body is too long");
            const id = script.lastId += 1;
            script.open.set(id, reply);
            script.requests.push({ id, route: req.url, body: body.toString("base64") });
            this.#wake(script);
        });
        await new Promise(resolve => script.server.listen(0, "127.0.0.1", resolve));
        script.dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-fake-script-")));
        fs.writeFileSync(path.join(script.dir, "script.mjs"), text(code));
        if (script.killed) return;
        const child = script.child = spawn(process.execPath, ["--max-old-space-size=256", "--permission", `--allow-fs-read=${script.dir}`, `--allow-fs-write=${script.dir}`,
            path.join(script.dir, "script.mjs")], {
            cwd: script.dir, detached: true, stdio: ["pipe", "pipe", "pipe", "pipe"],
            env: { PATH: process.env.PATH, HOME: script.dir, ...env, PILOTSWARM_WORKFLOW_ENDPOINT: `http://127.0.0.1:${script.server.address().port}` },
        });
        child.stdin.on("error", () => {});
        child.stdin.end(`${token}\n${text(stdin)}`);
        child.stdout.on("data", chunk => { script.stdout = tail(script.stdout, chunk, 16 * 1024); });
        child.stderr.on("data", chunk => { script.stderrBytes += chunk.length; script.stderr = tail(script.stderr, chunk, 16 * 1024); });
        child.stdio[3].on("data", chunk => { script.pipe = tail(script.pipe, chunk, 4 * 1024); });
        child.on("close", exitCode => this.#finish(script, "exit", exitCode));
    }

    /** Proves that no process of the script is left. */
    async cancel(ref) {
        const script = this.scripts.get(ref.callId);
        if (this.unproven) throw refuse("RELEASE_UNCONFIRMED", "A process of the script still lives.", true);
        if (script) await this.#kill(script, "cancel");
    }

    lookup(ref) {
        const script = this.scripts.get(ref.callId);
        return script && script.state !== "ended" ? { status: "running" } : { status: "unknown", jobTreeState: "exited" };
    }

    /** Another worker takes the channel: the scripts of the old one end. */
    async takeOver(epoch) {
        if (epoch <= this.epoch) return;
        this.epoch = epoch;
        await Promise.all([...this.scripts.values()].filter(script => script.ref.member.leaseEpoch < epoch).map(script => this.#kill(script, "takeover")));
    }

    get running() {
        return [...this.scripts.values()].filter(script => script.state === "running").length;
    }

    async close() {
        await Promise.all([...this.scripts.values()].map(script => this.#kill(script, "cancel")));
    }
}

/**
 * `provider` with a ScriptHost for each session: scripts run there, all other calls in `provider`. `host.deafTo`: the workers up
 * to this epoch reach nothing any more, as after the death of their process. A stopped worker still lives in a test's process.
 */
export function withScriptHost(provider, options) {
    const hosts = new Map();
    const hostOf = sessionId => {
        if (!hosts.has(sessionId)) hosts.set(sessionId, new ScriptHost(options));
        return hosts.get(sessionId);
    };
    const acquire = provider.acquire.bind(provider);
    const capabilities = provider.getExecutorCapabilities.bind(provider);
    return Object.assign(Object.create(provider), {
        id: provider.id, hosts, hostOf,
        getExecutorCapabilities: async request => ({ ...await capabilities(request), supportsScripts: true }),
        acquire: async request => {
            const handle = await acquire(request);
            const { sandbox } = handle;
            if (request.member.role !== "agent") return handle;
            const host = hostOf(request.member.sessionId);
            await host.takeOver(request.member.leaseEpoch);
            const isScript = ref => ref.callId.startsWith("wfs:");
            const heard = async () => { if (request.member.leaseEpoch <= (host.deafTo ?? 0)) await new Promise(() => {}); };
            return { ...handle, sandbox: {
                ...sandbox,
                invoke: async (call, signal) => {
                    if (call.name !== "workflow_script") return await sandbox.invoke(call, signal);
                    const result = host.invoke(call);
                    const aborted = new Promise((_, reject) => signal.addEventListener("abort", () => reject(refuse("PROVIDER_UNAVAILABLE", "aborted", true)), { once: true }));
                    return { callId: call.callId, ref: call.ref, jobTreeState: "exited", result: await Promise.race([result, aborted]) };
                },
                cancel: async (ref, signal) => await heard() ?? (isScript(ref) ? await host.cancel(ref) : await sandbox.cancel(ref, signal)),
                lookup: async (ref, signal) => (isScript(ref) ? host.lookup(ref) : await sandbox.lookup(ref, signal)),
                exchangeScript: async message => await heard() ?? await host.exchange(message),
            } };
        },
    });
}

/** `host` as the sandbox of a Workflow session (WorkflowScriptSandbox), without a journal. `host.lose` breaks the messages. */
export function scriptSandbox(host, log = []) {
    return {
        run: async ({ callId, onSend }) => {
            const ref = { callId, member: { sessionId: "s", leaseEpoch: 1 } };
            const answer = host.invoke({ ref, arguments: {} });
            onSend({ leaseEpoch: 1, exchange: message => {
                if (message.start) log.push("start");
                return host.lose ? Promise.reject(host.lose) : host.exchange({ ...message, ref });
            } });
            log.push("place");
            return { result: await answer };
        },
        live: async mine => [...host.scripts.values()].filter(({ ref, state }) => mine(ref.callId) && state !== "ended").map(({ ref }) => ref.callId),
        end: async callIds => {
            for (const callId of callIds) await host.cancel({ callId });
            return { left: [], leaseEpoch: 1 };
        },
    };
}
