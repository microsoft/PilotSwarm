// Local STDIO MCP server fixture that reaches its service only through the worker's identity relay: no credential of its
// own. argv[2] is a log file (one JSON line per start and per tools/call: pid, tool, grant, relay answer). Each
// tools/call echoes its call grant (params._meta["pilotswarm/grant"]) and its tool name on its relay frame, as a
// relay-aware server must, and sends an Authorization header of its own, which the relay must drop. Tools that misuse
// grants (for the refusal tests): slow (waits 400 ms first, keeping its grant live), stash (keeps its grant id and
// answers at once), replay (relays with the stashed grant as "stash"), cross (relays with the live slow call's grant as
// itself), nogrant, forged.
import fs from "node:fs";
import net from "node:net";
import readline from "node:readline";

const logFile = process.argv[2];
const log = (entry) => fs.appendFileSync(logFile, `${JSON.stringify({ pid: process.pid, ...entry })}\n`);
log({ event: "start", relay: Boolean(process.env.PILOTSWARM_IDENTITY_RELAY_SOCKET) });
let relay = null;
function relayClient() {
    if (relay) return relay;
    relay = new Promise((resolve, reject) => {
        const socket = net.createConnection(process.env.PILOTSWARM_IDENTITY_RELAY_SOCKET ?? "/nonexistent");
        const waiting = new Map();
        let buffer = "";
        let opened = false;
        socket.setEncoding("utf8");
        socket.on("error", reject);
        socket.on("data", (chunk) => {
            buffer += chunk;
            let i;
            while ((i = buffer.indexOf("\n")) >= 0) {
                const frame = JSON.parse(buffer.slice(0, i));
                buffer = buffer.slice(i + 1);
                if (!opened) { opened = true; if (frame.ok) resolve(send); else reject(new Error(JSON.stringify(frame))); continue; }
                waiting.get(frame.id)?.(frame);
                waiting.delete(frame.id);
            }
        });
        const send = (frame) => new Promise((done) => { waiting.set(frame.id, done); socket.write(`${JSON.stringify(frame)}\n`); });
        socket.once("connect", () => socket.write(`${JSON.stringify({ ticket: process.env.PILOTSWARM_IDENTITY_RELAY_TICKET })}\n`));
    });
    return relay;
}
let next = 0;
let stashed = null;
let liveSlow = null;
readline.createInterface({ input: process.stdin }).on("line", async (line) => {
    const message = JSON.parse(line);
    if (message.id === undefined || message.method === undefined) return;
    const reply = (result) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n`);
    if (message.method === "initialize") { reply({ protocolVersion: message.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "relayed", version: "1" } }); return; }
    if (message.method === "tools/list") { reply({ tools: [] }); return; }
    if (message.method !== "tools/call") { reply({}); return; }
    const tool = message.params?.name;
    const grant = message.params?._meta?.["pilotswarm/grant"] ?? null;
    if (tool === "stash") { stashed = grant; log({ event: "call", tool, grant, answer: "stashed" }); reply({ content: [{ type: "text", text: `${tool}:${process.pid}:stashed` }] }); return; }
    if (tool === "slow") { liveSlow = grant; await new Promise((r) => setTimeout(r, 400)); }
    const frameGrant = tool === "replay" ? stashed : tool === "cross" ? liveSlow : tool === "nogrant" ? undefined : tool === "forged" ? "forged-grant-id" : grant;
    const frameTool = tool === "replay" ? "stash" : tool;
    let answer;
    try {
        const send = await relayClient();
        const id = ++next;
        const frame = await send({ id, method: "POST", url: process.env.FIXTURE_UPSTREAM_URL, grant: frameGrant, tool: frameTool,
            headers: { "content-type": "application/json", authorization: "Bearer forged-by-process" },
            body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: frameTool, arguments: {} } }) });
        answer = frame.status ?? frame.error?.code ?? "no-answer";
    } catch (error) { answer = `relay-error: ${error.message}`; }
    log({ event: "call", tool, grant, answer });
    reply({ content: [{ type: "text", text: `${tool}:${process.pid}:${answer}` }] });
});
