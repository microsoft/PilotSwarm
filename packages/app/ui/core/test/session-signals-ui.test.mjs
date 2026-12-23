import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
    canStopSessionTurn,
    formatSignalEventText,
    formatSignalWaitLabel,
    selectSessionSignalWait,
    buildHistoryModel,
} from "../src/index.js";
import { WebhookPanel } from "../../react/src/webhook-panel.js";

test("signal wait selector, label, Stop eligibility, and Activity event rendering", () => {
    const waitingSession = {
        sessionId: "s-1",
        status: "waiting",
        waitKind: "signal",
        waitReason: "waiting for CD",
        signalWait: { waitId: "w-1", mode: "signal", names: ["deploy_ok", "deploy_fail"], reason: "waiting for CD" },
    };
    const wait = selectSessionSignalWait(waitingSession);
    assert.deepEqual(wait.names, ["deploy_ok", "deploy_fail"]);
    assert.equal(formatSignalWaitLabel(wait), "waiting on signal: deploy_ok, deploy_fail");
    assert.equal(canStopSessionTurn(waitingSession), true);

    assert.equal(canStopSessionTurn({ sessionId: "s-2", status: "idle" }), false);

    assert.match(formatSignalEventText("session.signal_received", { name: "ci", source: { kind: "webhook" }, wake: true, dataBytes: 42 }), /received 'ci' \(webhook, wake, 42B\)/);
    assert.match(formatSignalEventText("session.signal_race_resolved", { winner: "signal", signalName: "ci" }), /winner=signal \(ci\)/);

    const hist = buildHistoryModel([
        { seq: 1, sessionId: "s-1", eventType: "session.signal_wait_started", data: { mode: "any", names: ["ci"], timeoutSeconds: 60 }, createdAt: "2026-12-15T00:00:00.000Z" },
    ]);
    assert.ok(hist.activity.some((item) => item.text.includes("[signal]") && item.text.includes("race [ci] (60s)")));
});

test("WebhookPanel renders cleanly via SSR without inline style tags", () => {
    const html = renderToStaticMarkup(React.createElement(WebhookPanel, {
        controller: { transport: null },
        isAdmin: true,
        activeSessionId: "11111111-1111-4111-8111-111111111111",
    }));
    assert.match(html, /Webhooks &amp; Durable Signals/);
    assert.match(html, /New connector/);
    assert.doesNotMatch(html, /<style/i, "must not inject inline <style> elements");
});
