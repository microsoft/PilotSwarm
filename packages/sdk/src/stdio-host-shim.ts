#!/usr/bin/env node
/**
 * IDENT-MANIFEST step 5: the launcher shim the Copilot CLI starts in place of a STDIO MCP server. It holds no server code and no
 * credential: it connects to the worker's STDIO host registry over an owner-only Unix socket (a named pipe on Windows), presents its single-use
 * ticket, and then proxies stdin/stdout to the session's one host process (which runs with a scrubbed environment).
 */
import net from "node:net";

const SOCKET_ENV = "PILOTSWARM_STDIO_HOST_SOCKET";
const TICKET_ENV = "PILOTSWARM_STDIO_HOST_TICKET";

const socketPath = process.env[SOCKET_ENV];
const ticket = process.env[TICKET_ENV];
if (!socketPath || !ticket) {
    process.stderr.write("pilotswarm stdio host: no host socket or ticket\n");
    process.exit(2);
}

const socket = net.connect(socketPath);
let admitted = false;
let buffer = Buffer.alloc(0);
socket.on("connect", () => socket.write(`${JSON.stringify({ ticket })}\n`));
socket.on("data", (chunk: Buffer) => {
    if (admitted) { process.stdout.write(chunk); return; }
    buffer = Buffer.concat([buffer, chunk]);
    const newline = buffer.indexOf(10);
    if (newline < 0) return;
    const line = buffer.subarray(0, newline).toString("utf8");
    const rest = buffer.subarray(newline + 1);
    buffer = Buffer.alloc(0);
    let reply: any;
    try { reply = JSON.parse(line); } catch { reply = null; }
    if (!reply?.ok) {
        process.stderr.write(`pilotswarm stdio host refused: ${reply?.error?.code ?? "STDIO_HOST_REFUSED"}: ${reply?.error?.message ?? ""}\n`);
        socket.destroy();
        process.exit(1);
    }
    admitted = true;
    if (rest.length) process.stdout.write(rest);
    process.stdin.on("data", (data: Buffer) => socket.write(data));
    process.stdin.on("end", () => socket.end());
});
socket.on("close", () => process.exit(admitted ? 0 : 1));
socket.on("error", (error) => {
    process.stderr.write(`pilotswarm stdio host: ${error.message}\n`);
    process.exit(1);
});
