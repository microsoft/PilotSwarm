/** A message to a session whose program has ended is refused in words, on both ways, and changes nothing. */
import test from "node:test";
import assert from "node:assert/strict";
import { PilotSwarmClient } from "../../dist/client.js";
import { PilotSwarmManagementClient } from "../../dist/management-client.js";
import { DEFAULT_IDENTITY } from "../helpers/no-sandbox-catalog.mjs";

const REFUSED = { message: "Session root is a terminal orchestration and cannot accept new messages." };

function world(status) {
    const x = { status, updates: [], messages: [], starts: 0 };
    // A root session: its row does not say that it ended, or says "completed", which stops only a sub-agent.
    const row = { sessionId: "root", state: "completed", status: "completed", parentSessionId: null };
    const catalog = { ...DEFAULT_IDENTITY, getSession: async () => row, updateSession: async (_id, changes) => { x.updates.push(changes); }, getSessionCreationConfig: async () => ({}) };
    const duroxide = {
        getStatus: async () => { if (x.status === "unreadable") throw new Error("connection ended"); return { status: x.status }; },
        startOrchestrationVersioned: async () => { x.starts += 1; },
        enqueueEvent: async (_id, _queue, message) => { x.messages.push(JSON.parse(message)); },
    };
    return { x, catalog, duroxide };
}

const WAYS = {
    "the SDK client with a cached handle": ({ catalog, duroxide }) => {
        const client = new PilotSwarmClient({ waitThreshold: 30 });
        Object.assign(client, { _catalog: catalog, duroxideClient: duroxide });
        client.activeOrchestrations.set("root", "session-root");
        return (prompt) => client._ensureOrchestrationAndSend("root", prompt);
    },
    "the management client": ({ catalog, duroxide }) => {
        const mgmt = new PilotSwarmManagementClient({ store: "postgresql://unused" });
        Object.assign(mgmt, { _catalog: catalog, _duroxideClient: duroxide, _started: true, getSession: catalog.getSession, _assertSessionNotDetached: async () => {}, _workflowStoreOrNull: () => null });
        return (prompt) => mgmt.sendMessage("root", prompt);
    },
};

for (const [name, open] of Object.entries(WAYS)) {
    for (const status of ["Completed", "Failed", "Terminated"]) {
        test(`${name} refuses a message to a ${status} program before the row changes`, async () => {
            const { x, ...parts } = world(status);
            await assert.rejects(open(parts)("Are you there?"), REFUSED);
            assert.deepEqual([x.updates, x.messages, x.starts], [[], [], 0]);
        });
    }
    test(`${name} sends to a program that works, and when its status cannot be read`, async () => {
        for (const status of ["Running", "unreadable"]) {
            const { x, ...parts } = world(status);
            await open(parts)("Are you there?");
            assert.deepEqual([x.updates.map(({ state }) => state), x.messages.map(({ prompt }) => prompt), x.starts], [["running"], ["Are you there?"], 0]);
        }
    });
}

test("an answer to a session that has ended is refused too", async () => {
    const { x, ...parts } = world("Completed");
    const mgmt = new PilotSwarmManagementClient({ store: "postgresql://unused" });
    Object.assign(mgmt, { _catalog: parts.catalog, _duroxideClient: parts.duroxide, _started: true, getSession: parts.catalog.getSession, _assertSessionNotDetached: async () => {}, _workflowStoreOrNull: () => null });
    await assert.rejects(mgmt.sendAnswer("root", "Yes"), REFUSED);
    assert.deepEqual(x.messages, []);
});
