import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, it } from "node:test";
import {
    DUROXIDE_MAX_CUSTOM_STATUS_BYTES,
    DUROXIDE_MAX_KV_VALUE_BYTES,
    MAX_CHOICES_BYTES,
    MAX_CRON_REASON_BYTES,
    MAX_ERROR_MESSAGE_BYTES,
    MAX_OVERSIZED_REPLY_CORRECTIONS,
    MAX_QUESTION_BYTES,
    MAX_SESSION_LAST_ERROR_BYTES,
    MAX_TURN_REPLY_BYTES,
    MAX_WAIT_REASON_BYTES,
    boundParentPreview,
    boundQuestionAndChoices,
    boundTurnResult,
    buildOversizedReplyEvent,
    buildOversizedReplyFeedback,
    extractOrchestrationFailureText,
    jsonBytes,
    serializeBoundedJson,
    truncateErrorMessage,
    truncateReplyText,
    truncateTokenLimitText,
    utf8Bytes,
} from "../../dist/kv-bounds.js";
import { MAX_FIFO_ITEM_BYTES } from "../../dist/orchestration/state.js";
import * as current from "../../dist/orchestration/utils.js";
import * as frozen90 from "../../dist/orchestration_1_0_90/utils.js";
import * as frozen89 from "../../dist/orchestration_1_0_89/utils.js";
import { isAuthFailureError } from "../../dist/orchestration/utils.js";
import { isAuthFailureError as isAuthFailureError_1_0_89 } from "../../dist/orchestration_1_0_89/utils.js";

const { MAX_KV_VALUE_BYTES } = createRequire(import.meta.url)("duroxide");

function hasLoneSurrogate(text) {
    for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        if (code >= 0xd800 && code <= 0xdbff) {
            const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
            if (next < 0xdc00 || next > 0xdfff) return true;
            i++;
        } else if (code >= 0xdc00 && code <= 0xdfff) {
            return true;
        }
    }
    return false;
}

describe("kv-bounds unit contracts", () => {
    it("matches duroxide exported MAX_KV_VALUE_BYTES and fits fixed field caps inside KV and FIFO item limits", () => {
        assert.equal(DUROXIDE_MAX_KV_VALUE_BYTES, MAX_KV_VALUE_BYTES);
        assert.ok(MAX_KV_VALUE_BYTES > 0);
        // Reply (52 KiB) + wait reason (8 KiB) leaves >= 4 KiB envelope headroom under MAX_KV_VALUE_BYTES
        assert.ok(MAX_TURN_REPLY_BYTES + MAX_WAIT_REASON_BYTES + 4096 <= MAX_KV_VALUE_BYTES);
        // Question (24 KiB) + choices (24 KiB) leaves > 16 KiB headroom under MAX_KV_VALUE_BYTES
        assert.ok(MAX_QUESTION_BYTES + MAX_CHOICES_BYTES + 4096 < MAX_KV_VALUE_BYTES);
        // Error (12 KiB) leaves > 50 KiB headroom for retry prefixes and auth hints
        assert.ok(MAX_ERROR_MESSAGE_BYTES + 4096 < MAX_KV_VALUE_BYTES);
        // Cut question (24 KiB) + largest single choice answer (24 KiB) + envelope fits inside MAX_FIFO_ITEM_BYTES
        assert.ok(MAX_QUESTION_BYTES + MAX_CHOICES_BYTES + 1024 < MAX_FIFO_ITEM_BYTES);
        // Cron reason (48 KiB) echoed in both cronReason and waitReason fits inside customStatus (256 KiB)
        assert.ok(MAX_CRON_REASON_BYTES * 2 + 4096 < DUROXIDE_MAX_CUSTOM_STATUS_BYTES);
    });

    it("measures escaped UTF-8 JSON bytes and never splits 4-byte emoji or control characters", () => {
        const hostile = "\n\"\\\u0000\u0007\u001f😀".repeat(25_000);
        const res = truncateReplyText(hostile);
        assert.equal(res.truncated, true);
        assert.ok(jsonBytes(res.text) <= MAX_TURN_REPLY_BYTES);
        assert.equal(hasLoneSurrogate(res.text), false);
        assert.match(res.text, /\[Truncated: original reply was \d+ bytes \(\d+ bytes as JSON; limit 53248 bytes\)\. Full text is in the session transcript\.\]/);
    });

    it("applies fixed caps across TurnResult fields including nested queuedActions", () => {
        const big = "x".repeat(100_000);
        const waitRes = boundTurnResult({ type: "wait", seconds: 60, content: big, reason: big });
        assert.ok(jsonBytes(waitRes.content) <= MAX_TURN_REPLY_BYTES);
        assert.ok(jsonBytes(waitRes.reason) <= MAX_WAIT_REASON_BYTES);

        const errAuth = truncateErrorMessage("HEAD:" + "d".repeat(13_000) + " 401 Unauthorized");
        assert.equal(errAuth.truncated, true);
        assert.ok(jsonBytes(errAuth.text) <= MAX_ERROR_MESSAGE_BYTES);
        assert.ok(errAuth.text.startsWith("HEAD:"));
        assert.ok(errAuth.text.endsWith(" 401 Unauthorized"));
        assert.match(errAuth.text, /\.\.\. \[Truncated: original was \d+ bytes\] \.\.\./);
        const errConn = boundTurnResult({ type: "error", message: "HEAD:" + "😀".repeat(8_000) + "Connection is closed" });
        assert.ok(jsonBytes(errConn.message) <= MAX_ERROR_MESSAGE_BYTES);
        assert.equal(hasLoneSurrogate(errConn.message), false);
        assert.ok(errConn.message.endsWith("Connection is closed"));

        const withQueued = boundTurnResult({
            type: "completed",
            content: "ok",
            queuedActions: [
                { type: "cron", action: "set", intervalSeconds: 60, reason: big },
                { type: "cron_at", action: "set", schedule: { minute: 0, hour: 9, tz: "UTC", reason: big } },
            ],
        });
        assert.ok(jsonBytes(withQueued.queuedActions[0].reason) <= MAX_CRON_REASON_BYTES);
        assert.ok(jsonBytes(withQueued.queuedActions[1].schedule.reason) <= MAX_CRON_REASON_BYTES);
    });

    it("keeps choices exact in 24 KiB and opens allowFreeform with left-out note only when choices are dropped", () => {
        // Huge question + short choices: question cut to 24 KiB, choices exact, allowFreeform untouched
        const qOnly = boundQuestionAndChoices("Q\n".repeat(40_000), ["A", "B"], false);
        assert.equal(qOnly.questionCut, true);
        assert.equal(qOnly.choicesCut, false);
        assert.equal(qOnly.allowFreeform, false);
        assert.deepEqual(qOnly.choices, ["A", "B"]);
        assert.ok(jsonBytes(qOnly.question) <= MAX_QUESTION_BYTES);

        // Choices over 24 KiB: keep leading exact choices, set allowFreeform=true, append exact left-out note
        const choices = Array.from({ length: 6 }, (_, i) => `choice-${i}-` + "c".repeat(7_000));
        const cOver = boundQuestionAndChoices("Pick one", choices, false);
        assert.equal(cOver.choicesCut, true);
        assert.equal(cOver.allowFreeform, true);
        assert.ok(cOver.choices.length > 0 && cOver.choices.length < choices.length);
        for (let i = 0; i < cOver.choices.length; i++) assert.equal(cOver.choices[i], choices[i]);
        assert.ok(jsonBytes(cOver.choices) <= MAX_CHOICES_BYTES);
        assert.match(cOver.question, /\(\d+ of 6 choices left out: too long\)$/);

        // Question at 24,574 JSON bytes (<= 24,576) shortened ONLY to fit omission note MUST report questionCut=true
        const edgeQ = boundQuestionAndChoices("q".repeat(24_572), ["A", "x".repeat(25_000)], false);
        assert.equal(edgeQ.questionCut, true);
        assert.equal(edgeQ.choicesCut, true);
        assert.equal(edgeQ.allowFreeform, true);
        assert.deepEqual(edgeQ.choices, ["A"]);
        assert.ok(jsonBytes(edgeQ.question) <= MAX_QUESTION_BYTES);
        assert.ok(edgeQ.question.endsWith("(1 of 2 choices left out: too long)"));
    });

    it("applies the 3-case orchestration last guard only above the real duroxide limit", () => {
        // At or under limit: untouched byte-for-byte
        const quoteRef = "\"".repeat(938);
        const index = {
            schemaVersion: 1,
            nextSeq: 33,
            entries: Array.from({ length: 32 }, (_, i) => ({
                seq: i + 1, name: "s", receivedAt: 1700000000000 + i, wake: false, source: { kind: "api" }, payloadRef: quoteRef,
            })),
        };
        assert.ok(jsonBytes(index) <= DUROXIDE_MAX_KV_VALUE_BYTES);
        const untouched = serializeBoundedJson(index, DUROXIDE_MAX_KV_VALUE_BYTES);
        assert.equal(untouched.truncated, false);
        assert.equal(untouched.json, JSON.stringify(index));

        // Case 1: command response becomes same id and cmd with explicit size error
        const longCmd = "c".repeat(40_000);
        const cmd = serializeBoundedJson({ id: "cmd-1", cmd: longCmd, error: `Unknown command: ${longCmd}` }, DUROXIDE_MAX_KV_VALUE_BYTES);
        assert.equal(cmd.truncated, true);
        const parsedCmd = JSON.parse(cmd.json);
        assert.equal(parsedCmd.id, "cmd-1");
        assert.equal(parsedCmd.cmd, longCmd);
        assert.equal(parsedCmd.result, undefined);
        assert.match(parsedCmd.error, /Command response exceeded KV size limit/);

        // Case 2: signal view drops buffered[] entries only
        const view = {
            schemaVersion: 1,
            pendingWait: { waitId: "w-1", names: ["a"], reason: "waiting", armedAt: 1700000000000 },
            bufferedCount: 32,
            buffered: Array.from({ length: 32 }, (_, i) => ({ seq: i + 1, name: "sig", receivedAt: 1700000000000 + i, wake: false, payloadRef: "\"".repeat(1020) })),
            lastRaceOutcome: { kind: "timeout", waitId: "w-0", settledAt: 1699999999999 },
        };
        const boundedView = serializeBoundedJson(view, DUROXIDE_MAX_KV_VALUE_BYTES);
        assert.equal(boundedView.truncated, true);
        assert.ok(utf8Bytes(boundedView.json) <= DUROXIDE_MAX_KV_VALUE_BYTES);
        const parsedView = JSON.parse(boundedView.json);
        assert.deepEqual(parsedView.pendingWait, view.pendingWait);
        assert.equal(parsedView.bufferedCount, 32);
        assert.deepEqual(parsedView.lastRaceOutcome, view.lastRaceOutcome);
        assert.ok(parsedView.buffered.length > 0 && parsedView.buffered.length < 32);

        // Case 3: any other object halves longest top-level string until it fits, never splitting emoji
        const arbitrary = { type: "custom", note: "short", body: "😀".repeat(40_000) };
        const boundedOther = serializeBoundedJson(arbitrary, DUROXIDE_MAX_KV_VALUE_BYTES);
        assert.equal(boundedOther.truncated, true);
        assert.ok(utf8Bytes(boundedOther.json) <= DUROXIDE_MAX_KV_VALUE_BYTES);
        const parsedOther = JSON.parse(boundedOther.json);
        assert.equal(parsedOther.note, "short");
        assert.equal(hasLoneSurrogate(parsedOther.body), false);
    });

    it("preserves truncation marker in parent preview, sanitizes failure text, and separates reply vs field events", () => {
        const cut = truncateReplyText("A".repeat(80_000)).text;
        const preview = boundParentPreview(cut, 600);
        assert.ok(preview.length <= 600 && preview.includes("[Truncated:") && !hasLoneSurrogate(preview));

        const tok = truncateTokenLimitText("B".repeat(53_200));
        assert.ok(jsonBytes(tok.text) <= MAX_TURN_REPLY_BYTES && /output token limit/.test(tok.text));

        const err = extractOrchestrationFailureText({ orchStatusError: "KV\u0000err " + "E".repeat(10_000), existingLastError: "stale" });
        assert.ok(err && !err.includes("\u0000") && utf8Bytes(err) <= MAX_SESSION_LAST_ERROR_BYTES);
        assert.equal(extractOrchestrationFailureText({ orchStatusError: "x", existingLastError: "Retired", preserveAuthoritativeRowError: true }), "Retired");

        const fb = buildOversizedReplyFeedback({ rawBytes: 288539, jsonBytes: 329837, limitBytes: MAX_TURN_REPLY_BYTES, hitTokenLimit: true, outputTokens: 128000 });
        assert.match(fb, /288539 bytes.*329837 bytes as JSON.*128000 output tokens/);

        const replyEv = buildOversizedReplyEvent({
            rawBytes: 288539, jsonBytes: 329837, limitBytes: MAX_TURN_REPLY_BYTES,
            trigger: "size_and_output_token_limit", attempt: 1, action: "asked_to_shorten",
            meta: { model: "gpt-4.1", outputTokens: 128000, finishReason: "length" },
        });
        assert.equal(replyEv.data.action, "asked_to_shorten");
        assert.equal(replyEv.data.maxAttempts, MAX_OVERSIZED_REPLY_CORRECTIONS);
        assert.equal(replyEv.data.model, "gpt-4.1");

        const fieldEv = buildOversizedReplyEvent({ field: "question", rawBytes: 90_000, limitBytes: MAX_QUESTION_BYTES, action: "cut" });
        assert.deepEqual(fieldEv.data, { field: "question", sizeBytes: 90_000, limitBytes: MAX_QUESTION_BYTES, action: "cut" });
        assert.equal("model" in fieldEv.data, false);
        assert.equal("outputTokens" in fieldEv.data, false);
        assert.equal("finishReason" in fieldEv.data, false);
    });
});

describe("issue 629: exact command identity and whole words at an error cut", () => {
    it("keeps the exact id and cmd when only the short size error fits", () => {
        for (const length of [65_440, 65_473]) {
            const id = "cmd-12345678", cmd = "x".repeat(length);
            const value = { id, cmd, error: `Unknown command: ${cmd}`, schemaVersion: 1, version: 1, emittedAt: 1_750_000_000_000 };
            const { json } = serializeBoundedJson(value, DUROXIDE_MAX_KV_VALUE_BYTES);
            assert.ok(utf8Bytes(json) <= MAX_KV_VALUE_BYTES);
            assert.deepEqual(JSON.parse(json), { id, cmd, error: `${jsonBytes(value)} bytes` });
        }
    });

    it("does not turn a part of a word into an HTTP status at either cut", () => {
        const plain = "9401 4019 ".repeat(3_000);
        let cutInsideWord = 0;
        for (let shift = 0; shift < 10; shift++) {
            const text = "d".repeat(shift) + " " + plain;
            assert.equal(isAuthFailureError(text), false);
            const cut = truncateErrorMessage(text);
            assert.equal(cut.truncated, true);
            assert.ok(jsonBytes(cut.text) <= MAX_ERROR_MESSAGE_BYTES);
            assert.equal(isAuthFailureError(cut.text), false, `shift ${shift}, current`);
            assert.equal(isAuthFailureError_1_0_89(cut.text), false, `shift ${shift}, 1.0.89`);
            if (/_ \.\.\. \[Truncated|\] \.\.\. _/.test(cut.text)) cutInsideWord++;
        }
        assert.ok(cutInsideWord > 0);
        // Review example: the kept end would start at "401 ".
        assert.equal(isAuthFailureError(truncateErrorMessage("d".repeat(13_000) + "9401 " + "p".repeat(1_018)).text), false);
    });

    it("keeps a real status that ends or starts exactly at a cut", () => {
        const tail = "401 " + "p".repeat(1_018);
        assert.equal(isAuthFailureError(truncateErrorMessage("d".repeat(13_000) + " " + tail).text), true);
        // 11,213 characters before " 401" fill the 12 KiB exactly; with one more, only "40" fits, and the marker names the status.
        const atHead = (n) => truncateErrorMessage("-".repeat(n) + " 401 " + "-".repeat(9_000)).text;
        assert.equal(jsonBytes(atHead(11_213)), MAX_ERROR_MESSAGE_BYTES);
        assert.ok(atHead(11_213).includes(" 401 ... [Truncated"));
        assert.equal(isAuthFailureError(atHead(11_213)), true);
        assert.equal(isAuthFailureError(atHead(11_214)), true);
    });

    it("names the words that decide the retry when they stood only in the removed middle", () => {
        const middle = (words) => truncateErrorMessage(`${"x".repeat(12_000)} ${words} ${"y".repeat(2_048)}`).text;
        for (const [words, lostConnection, refusedSignIn] of [
            ["Connection is closed", true, false], ["401 Unauthorized", false, true], ["Bad credentials", false, true],
            ["No authentication info available", false, true], ["Authentication failed", false, true],
            ["Connection is closed, 401", true, true], ["502 Bad Gateway", false, false], ["9401 and 4019", false, false],
        ]) {
            const text = middle(words);
            assert.ok(jsonBytes(text) <= MAX_ERROR_MESSAGE_BYTES, words);
            for (const version of [current, frozen90, frozen89]) {
                assert.equal(version.isCopilotConnectionClosedError(text), lostConnection, words);
                assert.equal(version.isAuthFailureError(text), refusedSignIn, words);
            }
            assert.equal(/it says/.test(text), lostConnection || refusedSignIn, words);
            assert.equal(truncateErrorMessage(text).truncated, false, "a second cut changes nothing");
        }
        // One word stays in the kept start; the note must not push it out.
        const both = truncateErrorMessage(`${"x".repeat(11_100)} 401 ${"x".repeat(900)} Connection is closed ${"y".repeat(2_048)}`).text;
        assert.ok(current.isAuthFailureError(both) && current.isCopilotConnectionClosedError(both));
    });
});
