import test from "node:test";
import assert from "node:assert/strict";
import { appReducer, createInitialState } from "../src/index.js";

const models = [{ id: "model-one", name: "Saved model", url: "https://example.com", serverName: "example" }];

test("profile hydration preserves saved model references and unrelated profile settings", () => {
    let state = appReducer(createInitialState(), { type: "profileSettings/apply", settings: { semanticModels: models, themeId: "win95" } });
    assert.deepEqual(state.ui.semanticModels, models);
    state = appReducer(state, { type: "profileSettings/apply", settings: { touchScale: true } });
    assert.deepEqual(state.ui.semanticModels, models);
    assert.equal(state.ui.themeId, "win95");
    assert.equal(state.ui.touchScale, true);
});

test("an unsaved edit or removal survives polling and stale saves until its own save succeeds", () => {
    let state = appReducer(createInitialState(), { type: "profileSettings/apply", settings: { semanticModels: models } });
    state = appReducer(state, { type: "ui/semanticModels", models: [] });
    state = appReducer(state, { type: "profileSettings/apply", settings: { semanticModels: models } });
    assert.deepEqual(state.ui.semanticModels, []);
    assert.equal(state.ui.semanticModelsDirty, true);
    state = appReducer(state, { type: "ui/semanticModelsSaveStatus", status: "saved", revision: 0 });
    assert.equal(state.ui.semanticModelsDirty, true);
    state = appReducer(state, { type: "ui/semanticModelsSaveStatus", status: "error", revision: 1, error: "Offline" });
    assert.equal(state.ui.semanticModelsDirty, true);
    assert.equal(state.ui.semanticModelsError, "Offline");
    state = appReducer(state, { type: "ui/semanticModelsSaveStatus", status: "saved", revision: 1 });
    assert.equal(state.ui.semanticModelsDirty, false);
    assert.equal(state.ui.semanticModelsError, null);
    assert.deepEqual(state.ui.semanticModels, []);
});
