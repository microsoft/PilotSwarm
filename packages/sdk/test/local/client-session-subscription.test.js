import { randomUUID } from "node:crypto";
import { it, expect, vi } from "vitest";
import { PilotSwarmClient } from "../../src/client.ts";
import { useSuiteEnv } from "../helpers/local-env.js";
import { rootBinding } from "../helpers/identity-root-src.js";

const getEnv = useSuiteEnv(import.meta.url);

it.each(["workflow", "conversation"])("shares one poll and cursor for %s subscribers, including reconnect", async kind => {
    const { store, cmsSchema, duroxideSchema, factsSchema } = getEnv();
    const client = new PilotSwarmClient({ store, cmsSchema, duroxideSchema, factsSchema });
    await client.start();
    const unsubscribes = [];
    try {
        const catalog = client._getCatalog();
        const sessionId = randomUUID();
        await catalog.createSession(sessionId, kind === "workflow" ? { sessionKind: kind, ...rootBinding() } : { ...rootBinding() });
        const session = kind === "workflow" ? null : await client.resumeSession(sessionId);
        const failure = kind === "workflow" ? "workflow.state_failed" : "assistant.message";
        const end = kind === "workflow" ? "workflow.failed" : "session.idle";
        const write = (...types) => catalog.workflowStore().recordSessionEvents(sessionId, types.map(eventType => ({
            eventType, data: { runId: "run-1" },
        })));
        await write(failure);
        const poll = vi.spyOn(catalog, "getSessionEvents");
        const first = [], second = [], reconnected = [];
        unsubscribes.push(session ? session.on(event => first.push(event)) : client.subscribeSessionEvents(sessionId, event => first.push(event)));
        unsubscribes.push(client.subscribeSessionEvents(sessionId, event => second.push(event)));
        // Issue 516: position 0 now means "the first page". A subscriber that has seen no event
        // asks for the newest page by sending no position.
        expect(poll.mock.calls.map(([, after]) => after)).toEqual([undefined]);
        await expect.poll(() => [first[0]?.eventType, second[0]?.eventType]).toEqual([failure, failure]);
        await write(end);
        await expect.poll(() => [first.map(e => e.eventType), second.map(e => e.eventType)]).toEqual([[failure, end], [failure, end]]);
        unsubscribes.forEach(stop => stop());
        poll.mockClear();
        unsubscribes.push(client.subscribeSessionEvents(sessionId, event => reconnected.push(event)));
        expect(poll.mock.calls[0][1]).toBe(first[1].seq);
        await write(failure);
        await expect.poll(() => reconnected.map(event => event.eventType)).toEqual([failure]);
    } finally {
        unsubscribes.forEach(stop => stop());
        await client.stop();
    }
});
