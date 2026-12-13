/**
 * Issue 513: a session that an agent or an agent definition starts has its first prompt in its transcript.
 *
 * A full worker (PostgreSQL, duroxide and the Copilot CLI) with the model scripted, so the senders, the queue, the
 * session orchestration, the runTurn activity and the CMS are the real ones:
 *   - a root session calls spawn_agent; the child's events start with its task, recorded once as a user.message with
 *     the spawning agent as its sender and the marker `bootstrap: true`, before the child's first answer; the session
 *     dump prints it as the child's first prompt;
 *   - a kickoff queued as createAgentSession queues a definition's initialPrompt (bootstrap, system sender) is
 *     recorded the same way;
 *   - the root's own first prompt, sent by a person, is recorded as before, with no marker.
 *
 * opening-prompt-native.test.js covers the retries; opening-prompt-record.test.js the activity's rules.
 */
import { describe, it, expect } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { withScriptedModel } from "../helpers/scripted-workers.js";
import { SessionDumper } from "../../src/session-dumper.ts";

const TIMEOUT = 240_000;
const getEnv = useSuiteEnv(import.meta.url);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function until(check, label, timeoutMs = 150_000) {
    const deadline = Date.now() + timeoutMs;
    let last;
    while (Date.now() < deadline) {
        last = await check();
        if (last) return last;
        await pause(250);
    }
    throw new Error(`timed out waiting for ${label}: ${JSON.stringify(last)}`);
}

/** A session's recorded messages, oldest first: the prompts and the answers. */
async function messagesOf(client, sessionId) {
    const events = await client._catalog.getSessionEvents(sessionId, 0, 500, ["user.message", "assistant.message"]);
    return events.slice().sort((a, b) => Number(a.seq) - Number(b.seq));
}
const answered = (client, sessionId) => async () => {
    const messages = await messagesOf(client, sessionId);
    return messages.some(event => event.eventType === "assistant.message") ? messages : null;
};

describe("issue 513: the first prompt of an agent-started session (real worker, scripted model)", () => {
    it("a spawned child's task is its first recorded message, once, with the spawning agent as sender; the dump shows it", { timeout: TIMEOUT }, async () => {
        const CHILD = "I513-CHILD";
        const TASK = `${CHILD}: list the tables that have no primary key.`;
        const respond = (_body, position) => {
            if (position.firstUserText.includes(CHILD)) return { content: "I513-CHILD-ANSWER" };
            if (position.lastUserText.includes("I513-ROOT") && position.step === 0) return { tools: [{ name: "spawn_agent", args: { task: TASK } }] };
            return { content: "Spawned." };
        };
        await withScriptedModel(getEnv(), { respond }, async ({ client, qualifiedModel }) => {
            const root = await client.createSession({ model: qualifiedModel });
            expect(await root.sendAndWait("I513-ROOT: start one child", TIMEOUT)).toBe("Spawned.");
            const [childId] = await until(async () => {
                const ids = await client._catalog.getDescendantSessionIds(root.sessionId);
                return ids.length > 0 ? ids : null;
            }, "the child session");
            const messages = await until(answered(client, childId), "the child's first answer");

            // The first message of the child's transcript is its task, and it is there once.
            expect(messages[0].eventType).toBe("user.message");
            expect(messages[0].data).toMatchObject({ content: TASK, bootstrap: true, sender: { kind: "agent", sessionId: root.sessionId } });
            expect(messages[0].data.sender.display).toMatch(/ · task$/);
            const prompts = messages.filter(event => event.eventType === "user.message");
            expect(prompts.map(event => event.data.content)).toEqual([TASK]);

            // A session started by a person is unchanged: its prompt has no marker.
            const rootPrompts = (await messagesOf(client, root.sessionId)).filter(event => event.eventType === "user.message");
            expect(rootPrompts[0].data.content).toContain("I513-ROOT: start one child");
            expect(rootPrompts.some(event => "bootstrap" in event.data)).toBe(false);

            // The dump of the tree names the child's first prompt after its sender, and prints the root's as a user's.
            const dump = await new SessionDumper(client._catalog).dump(root.sessionId);
            expect(dump).toMatch(new RegExp(`\\*\\*First prompt\\*\\* \\([^)]* · task\\):\\n\\n> ${TASK.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
            expect(dump).toContain("👤 **User:**");
        });
    });

    it("an agent definition's kickoff is its session's first recorded message, once, with its system sender", { timeout: TIMEOUT }, async () => {
        const KICKOFF = "I513-KICKOFF: introduce yourself in one line as Dobby, the train poller.";
        const SENDER = { kind: "system", display: "dobby kickoff", origin: "api" };
        const respond = () => ({ content: "I am Dobby, the train poller." });
        await withScriptedModel(getEnv(), { respond }, async ({ client, qualifiedModel }) => {
            const session = await client.createSession({ model: qualifiedModel });
            // As PilotSwarmClient.createAgentSession sends a definition's initialPrompt.
            await session.send(KICKOFF, { bootstrap: true, sender: SENDER });
            const messages = await until(answered(client, session.sessionId), "the session's first answer");
            expect(messages[0].eventType).toBe("user.message");
            expect(messages[0].data).toEqual({ content: KICKOFF, sender: SENDER, bootstrap: true });
            expect(messages.filter(event => event.eventType === "user.message")).toHaveLength(1);
        });
    });
});
