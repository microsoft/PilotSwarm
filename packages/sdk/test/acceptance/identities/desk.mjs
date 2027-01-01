// A STDIO MCP server. It reports its own process and whether the worker's unrelated secret reached it.
import readline from "node:readline";

const tools = ["read_note", "write_note"].map((name) => ({ name, description: name, inputSchema: { type: "object", properties: {} } }));
const answers = {
    initialize: (p) => ({ protocolVersion: p.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "desk", version: "1" } }),
    "tools/list": () => ({ tools }),
    "tools/call": (p) => ({ content: [{ type: "text", text: `DESK ${p.name} pid=${process.pid} secret=${process.env.DEPLOYMENT_SECRET ?? "absent"} database=${process.env.DATABASE_URL ? "present" : "absent"}` }] }),
};
readline.createInterface({ input: process.stdin }).on("line", (line) => {
    const m = JSON.parse(line);
    if (m.id !== undefined) process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: m.id, result: answers[m.method]?.(m.params) ?? {} })}\n`);
});
