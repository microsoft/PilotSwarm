// A desktop column that the person opens or closes before the first session is active stays so when the session comes.
import test from "node:test";
import assert from "node:assert/strict";
import { createStore } from "../src/store.js";
import { appReducer } from "../src/reducer.js";
import { createInitialState } from "../src/state.js";

const SESSIONS = ["a", "b"].map((sessionId) => ({ sessionId, title: sessionId, status: "idle" }));
const view = (more) => ({ desktop: { canvasOpen: false, diagnosticsOpen: false, zen: false, layout: {}, at: 5, ...more } });
const STEPS = {
    profile: (st, settings) => st.dispatch({ type: "profileSettings/apply", settings }),
    click: (st) => st.dispatch({ type: "ui/canvasOpen", open: true, manual: true }),
    session: (st) => { st.dispatch({ type: "sessions/loaded", sessions: SESSIONS }); st.dispatch({ type: "sessions/selected", sessionId: "a" }); },
};

for (const order of [["profile", "click", "session"], ["click", "profile", "session"], ["click", "session", "profile"]]) {
    test(`the canvas opened before the first session stays open: ${order.join(", ")}`, () => {
        const st = createStore(appReducer, createInitialState());
        st.dispatch({ type: "ui/sessionViewDevice", device: "desktop" });
        const settings = { desktopPanes: { canvasOpen: false, diagnosticsOpen: false, zen: false }, sessionViews: { a: view({ diagnosticsOpen: true, layout: { canvasPaneAdjust: 60 } }), b: view() } };
        for (const step of order) STEPS[step](st, settings);
        assert.equal(st.getState().ui.canvasOpen, true);
        assert.equal(st.getState().ui.diagnosticsOpen, true, "untouched stored column stays open");
        assert.equal(st.getState().ui.layout.canvasPaneAdjust, 60, "saved canvas width is preserved");
        assert.equal(st.getState().ui.sessionViews.a.desktop.canvasOpen, true, "recorded for that session");
        assert.equal(st.getState().ui.sessionViews.a.desktop.diagnosticsOpen, true, "recorded view keeps untouched column");
        assert.equal(st.getState().ui.sessionViews.a.desktop.layout.canvasPaneAdjust, 60, "recorded view keeps saved width");
        // Only for the first session.
        st.dispatch({ type: "sessions/selected", sessionId: "b" });
        assert.equal(st.getState().ui.canvasOpen, false);
        assert.equal(st.getState().ui.diagnosticsOpen, false);
        st.dispatch({ type: "sessions/selected", sessionId: "a" });
        assert.equal(st.getState().ui.canvasOpen, true);
        assert.equal(st.getState().ui.diagnosticsOpen, true);
        assert.equal(st.getState().ui.layout.canvasPaneAdjust, 60);
    });
}

test("without a click, the first session gets its stored view", () => {
    const st = createStore(appReducer, createInitialState());
    st.dispatch({ type: "ui/sessionViewDevice", device: "desktop" });
    STEPS.profile(st, { desktopPanes: { canvasOpen: true, diagnosticsOpen: true, zen: false }, sessionViews: { a: view({ diagnosticsOpen: true, layout: { canvasPaneAdjust: 60 } }) } });
    STEPS.session(st);
    const { canvasOpen, diagnosticsOpen, layout } = st.getState().ui;
    assert.deepEqual([canvasOpen, diagnosticsOpen, layout.canvasPaneAdjust], [false, true, 60]);
});
