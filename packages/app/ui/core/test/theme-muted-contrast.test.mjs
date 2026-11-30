import test from "node:test";
import assert from "node:assert/strict";
import { getTheme } from "../src/themes/index.js";
import { contrastRatio } from "../src/themes/helpers.js";

test("keeps dark-theme muted gray text readable across portal surfaces", () => {
    for (const themeId of ["noctis", "noctis-obscuro"]) {
        const theme = getTheme(themeId);
        assert.ok(theme, `${themeId} should exist`);

        const paletteGray = contrastRatio(theme.palette.gray, theme.palette.background);
        assert.ok(paletteGray >= 4.5, `${themeId} palette gray contrast ${paletteGray?.toFixed(2)} < 4.5`);

        const modalMuted = contrastRatio(theme.page.modalMuted, theme.page.modalBackground);
        assert.ok(modalMuted >= 4.5, `${themeId} modal muted contrast ${modalMuted?.toFixed(2)} < 4.5`);

        const terminalGray = contrastRatio(theme.terminal.brightBlack, theme.terminal.background);
        assert.ok(terminalGray >= 4.5, `${themeId} terminal gray contrast ${terminalGray?.toFixed(2)} < 4.5`);
    }
});

test("keeps GitHub Light muted and user-chat colors readable against its background", () => {
    const theme = getTheme("github-light");
    assert.ok(theme, "GitHub Light should exist");

    for (const [label, fg, bg] of [
        ["palette gray", theme.palette.gray, theme.palette.background],
        ["modal muted", theme.page.modalMuted, theme.page.modalBackground],
        ["terminal gray", theme.terminal.brightBlack, theme.terminal.background],
        ["user chat text", theme.palette.userChat, theme.palette.background],
        ["user chat label", theme.palette.userChatLabel, theme.palette.background],
    ]) {
        const ratio = contrastRatio(fg, bg);
        assert.ok(ratio >= 4.5, `GitHub Light ${label} contrast ${ratio?.toFixed(2)} < 4.5`);
    }
});
