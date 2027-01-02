/**
 * Issue 629: how a turn ends when its request for a shorter reply fails, waits, says nothing or reports no usage.
 * A scripted stand-in for the CLI, because the order of its events decides.
 *
 * Run: npx vitest run test/local/oversized-reply-correction-end.test.js
 */
import { describe, expect, it } from "vitest";
import { ManagedSession } from "../../src/managed-session.ts";

const BIG = "a long line of text\n".repeat(20_000);

class ScriptedCli {
    all = []; byType = new Map(); prompts = [];
    constructor(steps) { this.steps = steps; }
    on(type, handler) {
        const list = typeof type === "function" ? this.all : (this.byType.get(type) ?? this.byType.set(type, []).get(type));
        const entry = handler ?? type;
        list.push(entry);
        return () => { const at = list.indexOf(entry); if (at >= 0) list.splice(at, 1); };
    }
    registerTools(tools) { this.tools = tools; }
    emit(type, data = {}) { for (const handler of [...this.all, ...(this.byType.get(type) ?? [])]) handler({ type, data }); }
    async send({ prompt }) {
        const step = this.steps[this.prompts.push(prompt) - 1];
        if (!step) throw new Error(`Unexpected send ${this.prompts.length}`);
        queueMicrotask(async () => { this.emit("assistant.turn_start"); await step(this); this.emit("assistant.turn_end"); this.emit("session.idle"); });
        return `m${this.prompts.length}`;
    }
    abort() {}
}
const says = (content, finishReason = "stop") => (cli) => {
    if (finishReason) cli.emit("assistant.usage", { finishReason, outputTokens: 9_000 });
    cli.emit("assistant.message", { content });
};
const fails = (message) => (cli) => {
    cli.emit("assistant.usage", { finishReason: "error" });
    cli.emit("session.error", { message });
};
const calls = (name, args) => (cli) => cli.tools.find((tool) => tool.name === name).handler(args);
async function turn(...steps) {
    const cli = new ScriptedCli(steps);
    const result = await new ManagedSession("correction-end", cli, { waitThreshold: 0, signalsTurn: true }).runTurn("go");
    expect(cli.prompts).toHaveLength(steps.length);
    return result;
}

describe("the end of a turn after a request for a shorter reply", () => {
    it.each(["upstream 502", "401 Unauthorized"])("an accepted request that fails with '%s' ends as this error, without the earlier answer", async (message) => {
        const result = await turn(says(BIG), fails(message));
        expect(result).toMatchObject({ type: "error", message: `Execution failed: ${message}` });
        expect(result.content).toBeUndefined();
        expect(result.retryable).toBeUndefined();
    });

    it("the second request that fails ends as an error too, and keeps an accepted schedule", async () => {
        const result = await turn(says(BIG), says(BIG), async (cli) => { await calls("cron", { seconds: 60, reason: "check" })(cli); fails("upstream 502")(cli); });
        expect(result).toMatchObject({ type: "error", message: "Execution failed: upstream 502", queuedActions: [{ type: "cron" }] });
    });

    it.each([["upstream 502", "401 Unauthorized"], ["401 Unauthorized", "upstream 502"]])("an earlier error '%s' does not hide the error of the request, '%s'", async (earlier, own) => {
        const result = await turn((cli) => { says(BIG)(cli); cli.emit("session.error", { message: earlier }); },
            async (cli) => { await calls("cron", { seconds: 60, reason: "check" })(cli); cli.emit("session.error", { errorType: "query", message: "No response was returned." }); fails(own)(cli); });
        expect(result).toMatchObject({ type: "error", message: `Execution failed: ${own}`, queuedActions: [{ type: "cron" }] });
    });

    it.each([[(cli) => fails("401 Unauthorized")(cli), /^Execution failed: 401 Unauthorized$/], [(cli) => cli.emit("assistant.usage", { finishReason: "error" }), /^(?!.*502)/]])(
        "the last message counts when the request wrote a tool call as text and failed (%#)", async (last, message) => {
            const asText = 'court\n<invoke name="wait">\n<parameter name="seconds">60</parameter>\n</invoke>';
            const result = await turn(says(BIG), (cli) => { says(asText)(cli); cli.emit("session.error", { message: "upstream 502" }); }, last);
            expect(result.type).toBe("error");
            expect(result.message).toMatch(message);
        });

    it("an earlier error does not hide a last step that failed with nothing", async () => {
        const result = await turn((cli) => { says(BIG)(cli); cli.emit("session.error", { message: "401 Unauthorized" }); }, (cli) => cli.emit("assistant.usage", { finishReason: "error" }));
        expect(result.type).toBe("error");
        expect(result.message).not.toMatch(/401/);
    });

    describe("the query error that the CLI can also report after a good answer", () => {
        const message = "Cannot read properties of null (reading 'length')";
        const queryError = (cli) => cli.emit("session.error", { errorType: "query", message });

        it("ends the turn as this error when the request got no text", async () => {
            const result = await turn(says(BIG), queryError);
            expect(result).toMatchObject({ type: "error", message: `Execution failed: ${message}` });
            expect(result.content).toBeUndefined();
        });

        it("does not hide a shorter reply", async () => {
            const result = await turn(says(BIG), (cli) => { says("Short and complete.")(cli); queryError(cli); });
            expect(result).toMatchObject({ type: "completed", content: "Short and complete." });
        });

        it("from before the request is not its failure", async () => {
            const result = await turn((cli) => { says(BIG)(cli); queryError(cli); }, (cli) => cli.emit("assistant.usage", { finishReason: "stop" }));
            expect(result.type).toBe("completed");
            expect(result.content).toMatch(/\[Truncated: original reply was/);
        });
    });

    it("a request that fails after new text sends no other request and keeps the new text", async () => {
        const result = await turn(says(BIG), (cli) => { says("Half a sentence", "length")(cli); fails("upstream 502")(cli); });
        expect(result.type).toBe("completed");
        expect(result.content).toMatch(/^Half a sentence/);
    });

    it("a request that gets nothing keeps the earlier answer, cut", async () => {
        const silent = (cli) => { cli.emit("assistant.usage", { finishReason: "stop" }); };
        const told = (cli) => { silent(cli); cli.emit("session.error", { errorType: "query", message: "No response was returned. Send your message again to retry." }); };
        for (const nothing of [silent, told]) {
            const result = await turn(says(BIG), nothing);
            expect(result.type).toBe("completed");
            expect(result.content).toMatch(/^a long line of text[^]*\[Truncated: original reply was/);
        }
    });

    it.each([["wait", { seconds: 60, reason: "new plan" }, "wait"], ["wait_for_signal", { names: ["done"], reason: "new plan" }, "signal_wait"]])(
        "a request that ends with %s and no text does not send the earlier answer", async (tool, args, type) => {
            const result = await turn(says(BIG), calls(tool, args));
            expect(result).toMatchObject({ type, reason: "new plan" });
            expect(result.content).toBeUndefined();
        });

    it("a request that only sets a schedule keeps the earlier answer, cut, and the schedule", async () => {
        const result = await turn(says(BIG), calls("cron", { seconds: 60, reason: "check" }));
        expect(result).toMatchObject({ type: "completed", queuedActions: [{ type: "cron" }] });
        expect(result.content).toMatch(/\[Truncated: original reply was/);
    });

    it("a short corrected reply without usage is final and has no mark", async () => {
        const result = await turn(says("Half an answ", "length"), says("Short and complete.", null));
        expect(result).toMatchObject({ type: "completed", content: "Short and complete." });
    });

    it("a large corrected reply without usage is still cut by its size", async () => {
        const result = await turn(says("Half an answ", "length"), says(BIG, null), says(BIG, null));
        expect(result.content).toMatch(/\[Truncated: original reply was/);
    });
});
