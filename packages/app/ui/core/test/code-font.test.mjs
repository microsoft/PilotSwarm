/**
 * The code font: a choice in Appearance between the theme's own default,
 * the bundled fonts and the system monospace stack.
 *
 * Run: node --test test/code-font.test.mjs
 */

import test from "node:test";
import assert from "node:assert/strict";
import { appReducer } from "../src/reducer.js";
import { createInitialState } from "../src/state.js";
import { DEFAULT_THEME_ID, getTheme, listThemes } from "../src/themes/index.js";
import { CODE_FONT_CHOICES, normalizeCodeFont, resolveCodeFont } from "../src/code-font.js";

test("Graphite is the default for new profiles and retired theme IDs, not for valid saved choices", () => {
    assert.equal(DEFAULT_THEME_ID, "graphite");
    assert.equal(createInitialState().ui.themeId, "graphite");
    assert.equal(createInitialState({ themeId: "spongebob" }).ui.themeId, "graphite");
    let state = createInitialState({ mode: "remote" });
    state = appReducer(state, { type: "profileSettings/apply", settings: { themeId: "workspace-dark" } });
    assert.equal(state.ui.themeId, "workspace-dark");
    state = appReducer(state, { type: "profileSettings/apply", settings: { codeFont: "system" } });
    assert.equal(state.ui.themeId, "workspace-dark");
    state = appReducer(state, { type: "profileSettings/apply", settings: { themeId: "spongebob" } });
    assert.equal(state.ui.themeId, "graphite");
    assert.equal(state.ui.codeFont, "system");
});

test("the theme's default applies until the person picks a font", () => {
    assert.equal(resolveCodeFont("theme", getTheme("horizon-dawn")), "jetbrains");
    assert.equal(resolveCodeFont(undefined, getTheme("horizon-dawn")), "jetbrains");
    for (const id of ["graphite", "clay"]) {
        assert.equal(resolveCodeFont("theme", getTheme(id)), "geist", id);
        assert.equal(resolveCodeFont(undefined, getTheme(id)), "geist", id);
    }
    for (const theme of listThemes().filter((t) => !["horizon-dawn", "graphite", "clay"].includes(t.id))) {
        assert.equal(resolveCodeFont("theme", theme), "system", theme.id);
    }
    assert.equal(resolveCodeFont("theme", { codeFont: "unknown" }), "system");
});

test("a picked font wins over the theme's default, both ways", () => {
    assert.equal(resolveCodeFont("system", getTheme("horizon-dawn")), "system");
    assert.equal(resolveCodeFont("jetbrains", getTheme("hearth")), "jetbrains");
    assert.equal(resolveCodeFont("geist", getTheme("horizon-dawn")), "geist");
    assert.equal(resolveCodeFont("system", getTheme("graphite")), "system");
    assert.equal(resolveCodeFont("jetbrains", getTheme("clay")), "jetbrains");
});

test("only the four choices are kept", () => {
    assert.deepEqual([...CODE_FONT_CHOICES], ["theme", "jetbrains", "geist", "system"]);
    for (const bad of ["fira", "", null, 3, {}]) assert.equal(normalizeCodeFont(bad), null);
    assert.equal(resolveCodeFont("fira", getTheme("hearth")), "system");
});

test("the choice starts at the theme default, is set by Appearance, and comes back from the profile", () => {
    let state = createInitialState({ mode: "remote" });
    assert.equal(state.ui.codeFont, "theme");
    state = appReducer(state, { type: "ui/codeFont", codeFont: "jetbrains" });
    assert.equal(state.ui.codeFont, "jetbrains");
    const same = appReducer(state, { type: "ui/codeFont", codeFont: "nonsense" });
    assert.equal(same, state, "an unknown value changes nothing");

    let loaded = createInitialState({ mode: "remote" });
    loaded = appReducer(loaded, { type: "profileSettings/apply", settings: { codeFont: "system" } });
    assert.equal(loaded.ui.codeFont, "system");
    // A profile without the key leaves the current choice alone.
    loaded = appReducer(loaded, { type: "profileSettings/apply", settings: { themeId: "hearth" } });
    assert.equal(loaded.ui.codeFont, "system");
});
