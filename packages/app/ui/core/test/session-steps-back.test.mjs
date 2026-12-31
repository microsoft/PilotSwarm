/** Back in the create-session dialog and in "Switch model": the step before, and no choice is lost. */
import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PilotSwarmUiController, appReducer, createInitialState, createStore } from "../src/index.js";
import { ModalLayer } from "../../react/src/web-app.js";

const model = (name, efforts, tiers) => ({ qualifiedName: `openai:${name}`, providerId: "openai", modelName: name, supportedReasoningEfforts: efforts, supportedContextTiers: tiers });
const FULL = model("full", ["low", "medium", "high"], ["default", "long_context"]);
const NO_TIER = model("no-tier", ["low", "high"], []);
const OTHER = model("other", ["low", "medium"], ["default", "long_context"]);
const PLAIN = model("plain", [], []);

function setup(parts = {}) {
    const created = [];
    const switched = [];
    const asked = [];
    const transport = {
        listSessions: async () => [], subscribeSession: () => () => {},
        getSession: async () => ({ sessionId: "s1", title: "One", status: "idle", model: FULL.qualifiedName }),
        listModels: async () => { asked.push("models"); return [FULL, NO_TIER, OTHER, PLAIN]; }, getDefaultModel: () => FULL.qualifiedName,
        getModelsByProvider: () => [{ providerId: "openai", type: "openai", models: [FULL, NO_TIER, OTHER, PLAIN] }],
        listCreatableAgents: async () => { asked.push("agents"); return [{ name: "builder", title: "Builder" }, { name: "tester", title: "Tester" }]; }, listCreatableWorkflows: async () => [],
        getSessionCreationPolicy: () => ({ creation: { allowGeneric: true } }),
        createSession: async (options) => { created.push(options); return { sessionId: "new-1", title: "New", status: "idle" }; },
        createSessionForAgent: async (agentName, options) => { created.push({ agentName, ...options }); return { sessionId: "new-1", title: "New", status: "idle" }; },
        setSessionModel: async (...args) => { switched.push(args); return {}; },
        ...parts,
    };
    const store = createStore(appReducer, createInitialState({ mode: "web" }));
    const controller = new PilotSwarmUiController({ store, transport });
    const modal = () => store.getState().ui.modal;
    const selected = () => { const item = modal().items[modal().selectedIndex]; return item.agentName ?? item.modelName ?? item.id; };
    return { created, switched, asked, controller, store, transport, modal, selected,
        at: () => [modal().type, selected()],
        choose: (id) => controller.dispatch({ type: "ui/modalSelection", index: modal().items.findIndex((item) => [item.id, item.agentName, item.modelName].includes(id)) }),
        next: () => controller.confirmModal(), back: () => controller.backInSessionDialog(),
        buttons: () => [...renderToStaticMarkup(React.createElement(ModalLayer, { controller })).split("ps-modal-footer")[1].matchAll(/<button[^>]*>([^<]*)</g)].map(([, text]) => text) };
}

test("Back goes through every step with the earlier choice selected, and forward again nothing is lost and nothing is asked again", async () => {
    const ui = setup();
    await ui.controller.openModelPicker();
    assert.deepEqual(ui.buttons(), ["Cancel", "Next"], "the first step has no Back");
    ui.back();
    assert.equal(ui.modal().type, "modelPicker");
    await ui.next();
    ui.choose("high");
    assert.deepEqual(ui.buttons(), ["Back", "Cancel", "Next"]);
    await ui.next();
    ui.choose("long_context");
    await ui.next();
    ui.controller.setAgentPickerSort("name");
    ui.controller.setAgentPickerQuery("t");
    ui.choose("tester");
    assert.deepEqual(ui.buttons(), ["Back", "Cancel", "Create Session"]);

    ui.back();
    assert.deepEqual(ui.at(), ["contextTierPicker", "long_context"]);
    ui.back();
    assert.deepEqual(ui.at(), ["reasoningEffortPicker", "high"]);
    ui.back();
    assert.deepEqual(ui.at(), ["modelPicker", "full"]);

    for (const step of [["reasoningEffortPicker", "high"], ["contextTierPicker", "long_context"], ["sessionAgentPicker", "tester"]]) {
        await ui.next();
        assert.deepEqual(ui.at(), step);
    }
    assert.deepEqual([ui.modal().query, ui.modal().sort], ["t", "name"]);
    assert.deepEqual(ui.asked, ["models", "agents"]);
    await ui.next();
    const [{ agentName, model: chosen, reasoningEffort, contextTier }] = ui.created;
    assert.deepEqual([agentName, chosen, reasoningEffort, contextTier], ["tester", FULL.qualifiedName, "high", "long_context"]);
});

test("another model: a step that it does not have is skipped in both directions, and an effort that it does not have becomes its default", async () => {
    const ui = setup();
    await ui.controller.openModelPicker();
    await ui.next();
    ui.choose("high");
    await ui.next();
    ui.choose("long_context");
    await ui.next();
    ui.choose("tester");
    for (let i = 0; i < 3; i += 1) ui.back();

    ui.choose("no-tier");
    await ui.next();
    assert.deepEqual(ui.at(), ["reasoningEffortPicker", "high"]);
    await ui.next();
    assert.deepEqual(ui.at(), ["sessionAgentPicker", "tester"]);
    ui.back();
    assert.deepEqual(ui.at(), ["reasoningEffortPicker", "high"], "the context step is skipped backward too");
    ui.back();

    ui.choose("other");
    await ui.next();
    assert.deepEqual(ui.at(), ["reasoningEffortPicker", "medium"]);
    await ui.next();
    assert.deepEqual(ui.at(), ["contextTierPicker", "long_context"], "the window from before the other model");
    ui.back();
    ui.back();

    ui.choose("plain");
    await ui.next();
    assert.deepEqual(ui.at(), ["sessionAgentPicker", "tester"]);
    await ui.next();
    assert.deepEqual([ui.created[0].model, Object.hasOwn(ui.created[0], "reasoningEffort"), Object.hasOwn(ui.created[0], "contextTier")], [PLAIN.qualifiedName, false, false]);
});

test("a refused session still has Back, with all choices", async () => {
    const ui = setup({ createSessionForAgent: async () => { throw new Error("No budget."); } });
    await ui.controller.openModelPicker();
    ui.choose("no-tier");
    await ui.next();
    await ui.next();
    ui.choose("builder");
    await ui.next();
    assert.deepEqual([...ui.at(), ui.modal().error.message], ["sessionAgentPicker", "builder", "No budget."]);
    ui.back();
    assert.equal(ui.modal().type, "reasoningEffortPicker");
    await ui.next();
    assert.deepEqual([...ui.at(), ui.modal().error], ["sessionAgentPicker", "builder", null]);
});

test("Back or Cancel while the agents load: the dialog does not open over it", async () => {
    for (const leave of ["back", "cancel"]) {
        let answer;
        const ui = setup({ listCreatableAgents: () => new Promise((resolve) => { answer = resolve; }) });
        await ui.controller.openModelPicker();
        ui.choose("no-tier");
        await ui.next();
        const opening = ui.next();
        if (leave === "back") ui.back(); else ui.controller.closeModal();
        answer([{ name: "builder", title: "Builder" }]);
        await opening;
        assert.deepEqual([ui.modal()?.type, ui.created], [leave === "back" ? "modelPicker" : undefined, []]);
    }
});

test("a slow answer counts only for the Next that asked: not for another model at the same step, and not for a new dialog", async () => {
    for (const leave of ["back", "cancel"]) {
        const answers = [];
        const ui = setup({ listCreatableAgents: () => new Promise((resolve) => { answers.push(resolve); }) });
        await ui.controller.openModelPicker();
        ui.choose("no-tier");
        await ui.next();
        const first = ui.next();
        if (leave === "back") ui.back(); else { ui.controller.closeModal(); await ui.controller.openModelPicker(); }
        ui.choose("no-tier");
        await ui.next();
        ui.choose("low");
        answers[0]([]);
        await first;
        assert.deepEqual([ui.at(), ui.created], [["reasoningEffortPicker", "low"], []]);
        const second = ui.next();
        await new Promise((resolve) => setImmediate(resolve));
        answers[1]([]);
        await second;
        assert.deepEqual(ui.created.map((options) => options.reasoningEffort), ["low"]);
    }
});

test("Switch model has Back too, and its last step says so", async () => {
    const ui = setup();
    ui.store.dispatch({ type: "sessions/loaded", sessions: [{ sessionId: "s1", title: "One", status: "idle", model: FULL.qualifiedName }] });
    ui.store.dispatch({ type: "sessions/selected", sessionId: "s1" });
    await ui.controller.openSwitchModelPicker();
    assert.deepEqual([ui.modal().type, ui.buttons()], ["modelPicker", ["Cancel", "Next"]]);
    ui.choose("plain");
    assert.deepEqual(ui.buttons(), ["Cancel", "Switch Model"], "this model has no other step");
    ui.choose("no-tier");
    await ui.next();
    assert.deepEqual(ui.buttons(), ["Back", "Cancel", "Switch Model"]);
    ui.back();
    ui.choose("full");
    await ui.next();
    ui.choose("high");
    assert.deepEqual(ui.buttons(), ["Back", "Cancel", "Next"]);
    await ui.next();
    assert.deepEqual([ui.modal().type, ui.buttons()], ["contextTierPicker", ["Back", "Cancel", "Switch Model"]]);
    ui.back();
    assert.deepEqual(ui.at(), ["reasoningEffortPicker", "high"]);
});
