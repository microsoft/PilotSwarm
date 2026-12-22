/**
 * ASME-DELEAK Q5 on the MCP server: a retired PILOTSWARM_USER_SESSION_* setting stops startup by name, before the
 * registry seals and before any client exists. What a session may use is declared per identity (policy.features).
 *
 * Run: node --test mcp/test/unit/retired-user-session-settings.unit.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";

test("the MCP server refuses a retired PILOTSWARM_USER_SESSION_* setting at startup, by name, never printing its value", async () => {
    process.env.PILOTSWARM_USER_SESSION_FACTS = "value-not-printed";
    try {
        const { createContext } = await import("../../dist/src/context.js");
        await assert.rejects(createContext({ apiUrl: "http://127.0.0.1:9/never", transport: "stdio" }),
            (e) => e.code === "USER_SESSION_SETTINGS_RETIRED" && e.message.includes("PILOTSWARM_USER_SESSION_FACTS")
                && !e.message.includes("value-not-printed") && /policy\.features/.test(e.message));
    } finally {
        delete process.env.PILOTSWARM_USER_SESSION_FACTS;
    }
});
