/**
 * helpers/scripted-suite.mjs: the tests of a `describe.concurrent` file share
 * one scripted model. When one of them ends, the others keep their requests.
 * And the script answers a person's prompt, not a notice of the Copilot CLI.
 *
 * Run: npx vitest run test/local/scripted-suite.test.js
 */
import { expect, it } from "vitest";
import { answersFor, providerOfRequest, scriptedModelOfFile, withoutCliNotices } from "../helpers/scripted-suite.mjs";

it("keeps a test's requests when another test of the file ends", async () => {
    const catalogBefore = process.env.PS_MODEL_PROVIDERS_PATH;
    const file = scriptedModelOfFile("shared", { respond: answersFor({ "first question": [{ content: "first" }] }) });
    await file.start();
    try {
        const ask = async () => (await fetch(`${file.model().baseUrl}/chat/completions`, {
            method: "POST",
            headers: { authorization: "Bearer synthetic-scripted" },
            body: JSON.stringify({ model: "scripted-model", messages: [{ role: "user", content: "first question" }], tools: [{ type: "function", function: { name: "any" } }] }),
        })).json();
        expect((await ask()).choices[0].message.content).toBe("first");
        file.model().setResponder(() => ({ content: "the other test's answer" }));

        // The other test ends here, between this test's request and its check.
        file.afterTest();

        const requests = file.model().sessionRequests("first question");
        expect(requests).toHaveLength(1);
        expect(providerOfRequest(requests[0])).toBe("scripted");
        expect((await ask()).choices[0].message.content, "the file's own answers are back").toBe("first");
    } finally {
        await file.stop();
    }
    expect(process.env.PS_MODEL_PROVIDERS_PATH).toBe(catalogBefore);
});

it("answers a steer also when the CLI adds a notice about a shell after it", () => {
    const call = (id, name) => ({ role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name, arguments: "{}" } }] });
    const conversation = [
        { role: "user", content: "Use the bash tool once" },
        call("fixture-1-0", "bash"),
        { role: "tool", tool_call_id: "fixture-1-0", content: "moved to background by the user" },
        { role: "user", content: "Also mention KIWI" },
    ];
    // What Copilot CLI 1.0.112 sends when the shell ends before the next model request.
    const notice = [
        { role: "user", content: '<system_notification>\nShell command "x" (shellId: 0) has completed successfully.\n</system_notification>' },
        call("0ae47de6-28bc-40cd-bb25-f86144733036", "read_bash"),
        { role: "tool", tool_call_id: "0ae47de6-28bc-40cd-bb25-f86144733036", content: "done" },
    ];
    const respond = answersFor({ "KIWI": [{ content: "KIWI" }], "Use the bash tool once": [{ content: "first" }, { content: "second" }] });
    expect(respond({ messages: conversation })).toEqual({ content: "KIWI" });
    expect(respond({ messages: [...conversation, ...notice] })).toEqual({ content: "KIWI" });
    expect(withoutCliNotices({ messages: [...conversation, ...notice] }).messages).toEqual(conversation);
    // A notice changes no step of the model's own turn either.
    expect(respond({ messages: [...conversation.slice(0, 3), ...notice] })).toEqual({ content: "second" });
});
