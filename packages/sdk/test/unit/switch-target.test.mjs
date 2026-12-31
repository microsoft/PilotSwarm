/** helpers/model-selection.mjs, findSwitchTarget: which model a live test can switch to. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { ModelProviderRegistry } from "../../dist/model-providers.js";
import { findSwitchTarget } from "../helpers/model-selection.mjs";

const GPT = { id: "one", type: "openai", baseUrl: "https://one.example/v1", apiKey: "synthetic", models: ["gpt-a"] };
const CLAUDE = { id: "two", type: "anthropic", baseUrl: "https://two.example", apiKey: "synthetic", models: ["claude-a"] };
const copilot = (githubToken) => ({ id: "copilot", type: "github", ...(githubToken ? { githubToken } : {}), models: ["claude-b"] });
/** The target for the first model of these providers, by its name. */
const targetOf = (providers, opts) => {
    const registry = new ModelProviderRegistry({ providers });
    return findSwitchTarget(registry, registry.allModels[0], opts)?.qualifiedName;
};

test("two providers with one model each are enough, and the same provider comes first", () => {
    assert.equal(targetOf([GPT, CLAUDE]), "two:claude-a");
    assert.equal(targetOf([{ ...GPT, models: ["gpt-a", "gpt-b"] }, CLAUDE]), "one:gpt-b");
    assert.equal(targetOf([GPT]), undefined);
});

test("a GitHub Copilot model is a target with the token of its catalog entry or the worker's own", (t) => {
    process.env.TEST_SWITCH_COPILOT_TOKEN = "synthetic";
    t.after(() => { delete process.env.TEST_SWITCH_COPILOT_TOKEN; });
    assert.equal(targetOf([GPT, copilot("env:TEST_SWITCH_COPILOT_TOKEN")]), "copilot:claude-b", "the catalog's token");
    assert.equal(targetOf([GPT, copilot()], { githubToken: "synthetic" }), "copilot:claude-b", "the worker's token");
    assert.equal(targetOf([GPT, copilot()]), undefined, "no token");
    assert.equal(targetOf([GPT, copilot("env:TEST_SWITCH_NO_SUCH_TOKEN")]), undefined, "a token that is not set");
    assert.equal(targetOf([GPT, copilot(), CLAUDE]), "two:claude-a", "the next usable one");
});
