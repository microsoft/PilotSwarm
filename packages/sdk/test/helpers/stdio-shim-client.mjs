// Test helper: the launcher shim exactly as the CLI starts it (command, args and env from a host ticket), driven as a
// line-delimited JSON-RPC client. Shared by the STDIO host and executor tests.
//
// A shim that exits answers every waiting and every later request with SHIM_EXITED, and its stdio pipes are closed: a
// broken host fails the test at once and leaves no handle open. The exit is tracked on its own, apart from its code: a
// signal exit reports code null (the signal is kept in `exitStatus()`), and it settles pending and later requests too.
import { spawn } from "node:child_process";

export function shimClient(t, launch, { env = {} } = {}) {
    const proc = spawn(launch.command, launch.args, { env: { ...process.env, ...launch.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    const waiting = new Map();
    proc.stdout.on("data", (chunk) => {
        out += chunk;
        let nl;
        while ((nl = out.indexOf("\n")) >= 0) {
            const message = JSON.parse(out.slice(0, nl)); out = out.slice(nl + 1);
            waiting.get(message.id)?.(message);
            waiting.delete(message.id);
        }
    });
    proc.stderr.on("data", (chunk) => { err += chunk; });
    const exit = new Promise((resolve) => proc.once("exit", (code) => resolve(code)));
    let exited = false;
    let exitStatus = null;
    const shimExited = (id) => ({ jsonrpc: "2.0", id, error: { code: -32000,
        message: `SHIM_EXITED: the launcher shim exited (${exitStatus?.signal ?? exitStatus?.code})` } });
    const closePipes = () => { for (const pipe of [proc.stdin, proc.stdout, proc.stderr]) { try { pipe.destroy(); } catch {} } };
    proc.once("exit", (code, signal) => {
        exited = true;
        exitStatus = { code, signal };
        for (const [id, resolve] of waiting) resolve(shimExited(id));
        waiting.clear();
        closePipes();
    });
    proc.stdin.on("error", () => {});
    t.after(() => { try { proc.kill(); } catch {} closePipes(); });
    let nextId = 1;
    return {
        proc, exit, stderr: () => err,
        exited: () => exited,
        exitStatus: () => exitStatus,
        request(method, params = {}) {
            const id = nextId++;
            if (exited) return Object.assign(Promise.resolve(shimExited(id)), { id });
            const reply = new Promise((resolve) => waiting.set(id, resolve));
            proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
            return Object.assign(reply, { id });
        },
        notify(method, params = {}) { if (!exited) proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`); },
    };
}
