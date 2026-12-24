/**
 * helpers/scripted-suite.mjs: tests of a `describe.concurrent` file share one
 * scripted model, and one that ends must not take the requests of another.
 *
 * Run: npx vitest run test/local/scripted-suite.test.js
 */
import { describe, expect, it } from "vitest";
import { answersFor, providerOfRequest, useScriptedModel } from "../helpers/scripted-suite.mjs";

const model = useScriptedModel(import.meta.url, { respond: answersFor({ "first question": [{ content: "first" }] }) });

const ask = async (content, credential) => (await fetch(`${model().baseUrl}/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${credential}` },
    body: JSON.stringify({ model: "scripted-model", messages: [{ role: "user", content }], tools: [{ type: "function", function: { name: "any" } }] }),
})).json();

describe.concurrent("a scripted model that two tests share", () => {
    let asked;
    let otherEnded;
    const hasAsked = new Promise((resolve) => { asked = resolve; });
    const otherHasEnded = new Promise((resolve) => { otherEnded = resolve; });

    it("keeps a test's requests while another test ends", async () => {
        expect((await ask("first question", "synthetic-scripted")).choices[0].message.content).toBe("first");
        asked();
        await otherHasEnded;
        const requests = model().sessionRequests("first question");
        expect(requests).toHaveLength(1);
        expect(providerOfRequest(requests[0])).toBe("scripted");
    });

    it("ends between the request of the other test and its check", async ({ onTestFinished: finished }) => {
        finished(() => otherEnded());
        await hasAsked;
    });
});
