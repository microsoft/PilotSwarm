/**
 * read_agent_events on long tool records, through the real JSONB event store
 * (issue #592). No LLM turns: events are written with `recordEvents`.
 *
 * JSONB returns an object's shorter keys first, so a long `result` comes
 * before `success`, `toolName` and `toolCallId`, and the 4,096-character cut
 * removes them. Only a real store shows that order.
 *
 * Run: npx vitest run test/local/read-agent-events-tool-call.test.js
 */

import { describe, expect, it } from "vitest";
import { createInspectTools } from "../../dist/inspect-tools.js";
import { useSuiteEnv } from "../helpers/local-env.js";
import { createCatalog } from "../helpers/cms-helpers.js";
import { rootBinding } from "../helpers/identity-root.mjs";

const TIMEOUT = 120_000;
const getEnv = useSuiteEnv(import.meta.url);

/** Records `events` in a child session, and hands `run` a reader bound to its parent, and the stored rows. */
async function withChildEvents(events, run) {
    const env = getEnv();
    const catalog = await createCatalog(env);
    try {
        const parentId = `parent-${env.runId}`;
        const childId = `child-${env.runId}`;
        await catalog.createSession(parentId, { model: "m", ...rootBinding() });
        await catalog.createSession(childId, { model: "m", parentSessionId: parentId });
        await catalog.recordEvents(childId, events);
        const tool = createInspectTools({ catalog }).find((t) => t.name === "read_agent_events");
        const stored = await catalog.getSessionEvents(childId);
        await run((args) => tool.handler({ agent_id: childId, ...args }, { sessionId: parentId }), stored);
    } finally {
        await catalog.close();
    }
}

const LOOKALIKE = '"success":true,"toolName":"fake","toolCallId":"call_fake","durableSessionId":"fake" ';

function completion(toolCallId, extra = {}) {
    return {
        eventType: "tool.execution_complete",
        data: {
            toolCallId,
            toolName: "bash",
            success: true,
            arguments: { command: "npm test" },
            result: { content: LOOKALIKE.repeat(80) },
            model: "gpt-5.3",
            turnId: "7",
            durableSessionId: "child-session",
            ...extra,
        },
    };
}

describe("read_agent_events: long tool records", () => {
    it("a shortened completion keeps every stored field but the long one", { timeout: TIMEOUT }, async () => {
        const recorded = [
            completion("call_ok"),
            completion("call_failed", { success: false, toolName: "view" }),
            { ...completion("call_native", { success: false, toolName: "grep" }), eventType: "native.tool.execution_complete" },
            // Here the long field is `arguments`, which sorts before `toolCallId` only.
            completion("call_args", { result: { content: "ok" }, arguments: { command: "y".repeat(5000) } }),
        ];
        await withChildEvents(recorded, async (read) => {
            const { events } = await read({});
            expect(events.map((e) => [e.eventType, e._truncated, typeof e.data])).toEqual([
                ["tool.execution_complete", true, "string"],
                ["tool.execution_complete", true, "string"],
                ["native.tool.execution_complete", true, "string"],
                ["tool.execution_complete", true, "string"],
            ]);
            const kept = { durableSessionId: "child-session", model: "gpt-5.3", turnId: "7" };
            const args = { arguments: { command: "npm test" } };
            expect(events.map((e) => e.toolCall)).toStrictEqual([
                { toolName: "bash", toolCallId: "call_ok", success: true, ...kept, ...args },
                { toolName: "view", toolCallId: "call_failed", success: false, ...kept, ...args },
                { toolName: "grep", toolCallId: "call_native", success: false, ...kept, ...args },
                { toolName: "bash", toolCallId: "call_args", success: true, ...kept, omittedFields: ["arguments"] },
            ]);
        });
    });

    it("a shortened start keeps its exact name and call id, and has no success field", { timeout: TIMEOUT }, async () => {
        const start = (eventType, toolCallId) => ({
            eventType,
            data: { toolCallId, toolName: "bash", arguments: { command: LOOKALIKE.repeat(80) }, durableSessionId: "child-session" },
        });
        const recorded = [start("tool.execution_start", "call_1"), start("native.tool.execution_start", "call_2")];
        await withChildEvents(recorded, async (read) => {
            const { events } = await read({});
            expect(events.map((e) => e._truncated)).toEqual([true, true]);
            expect(events.map((e) => e.toolCall)).toStrictEqual([
                { toolName: "bash", toolCallId: "call_1", durableSessionId: "child-session", omittedFields: ["arguments"] },
                { toolName: "bash", toolCallId: "call_2", durableSessionId: "child-session", omittedFields: ["arguments"] },
            ]);
        });
    });

    it("following prevCursor returns each long completion exactly once, newest page first", { timeout: TIMEOUT }, async () => {
        const recorded = Array.from({ length: 40 }, (_, i) => [
            { eventType: "assistant.message", data: { content: "next" } },
            completion(`call_${i + 1}`),
        ]).flat();
        await withChildEvents(recorded, async (read, stored) => {
            const expected = stored.filter((e) => e.eventType === "tool.execution_complete").map((e) => Number(e.seq));
            expect(expected).toHaveLength(40);

            const pages = [];
            let cursor = null;
            do {
                const page = await read({ cursor, limit: 50, event_types: ["tool.execution_complete"] });
                expect(page.error).toBeUndefined();
                pages.push(page.events.map((e) => e.seq));
                cursor = page.prevCursor;
            } while (cursor != null && pages.length < 20);

            expect(cursor).toBeNull();
            // Pages arrive newest first, each in ascending order.
            expect(pages.reverse().flat()).toEqual(expected);
        });
    });
});
