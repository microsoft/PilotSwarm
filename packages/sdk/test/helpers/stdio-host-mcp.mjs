// Local STDIO MCP server fixture for the STDIO host tests: no credentials or network. argv[2] is a log file: one JSON
// line per start ({ pid }) and per request ({ pid, method, tool }). Tools: read_note, write_note, slow (answers after
// 300 ms), crash (exits), env (answers with its own environment and argv). A second initialize is logged as such (the
// host must never send one).
import readline from "node:readline";
import { appendFileSync } from "node:fs";

const logFile = process.argv[2];
const names = ["read_note", "write_note", "slow", "crash", "env"];
const log = (entry) => { if (logFile) appendFileSync(logFile, `${JSON.stringify({ pid: process.pid, ...entry })}\n`); };
log({ event: "start", ppid: process.ppid });
let initialized = 0;
readline.createInterface({ input: process.stdin }).on("line", (line) => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    log({ method: message.method ?? null, tool: message.params?.name ?? null, id: message.id ?? null });
    if (message.id === undefined || message.method === undefined) return;
    const reply = (result) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n`);
    if (message.method === "initialize") {
        initialized += 1;
        // NOTES_INIT_DELAY_MS: a slow start (the host's start waits on this answer).
        const delay = Number(process.env.NOTES_INIT_DELAY_MS ?? 0);
        if (delay > 0) {
            setTimeout(() => reply({ protocolVersion: message.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "notes", version: String(initialized) } }), delay);
            return;
        }
        reply({ protocolVersion: message.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "notes", version: String(initialized) } });
    } else if (message.method === "tools/list") {
        reply({ tools: names.map((name) => ({ name, description: name, inputSchema: { type: "object", properties: {} } })) });
    } else if (message.method === "tools/call") {
        const name = message.params?.name;
        if (name === "crash") process.exit(3);
        if (name === "env") { reply({ content: [{ type: "text", text: JSON.stringify({ env: process.env, argv: process.argv }) }] }); return; }
        const answer = () => reply({ content: [{ type: "text", text: `${name}:${process.pid}` }] });
        if (name === "slow") setTimeout(answer, 300); else answer();
    } else reply({});
});
