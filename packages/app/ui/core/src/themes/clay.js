import { createTheme, THEME_GROUP_OTHER } from "./helpers.js";

// Clay. Sage & Clay studio reading room: glazed pine top banner with a fired
// terracotta horizon rule, celadon-sage section headers, warm unglazed
// stoneware/ivory panes, and architectural two-tone dialogs. Geist Mono is the
// default font for the whole screen.
//
// Status colours hold >= 4.5:1 on ivory and stoneware; red and green keep
// their meaning, and terracotta is distinct from Failed red.

const PAPER = "#e1e5de";
const IVORY = "#fbfaf6";
const STONE = "#f5f2ea";
const LINE = "#c1ccc0";
const INK = "#1b221f";
const MUTED = "#56615c";
const SAGE_ACCENT = "#295c4b";

const clayTheme = createTheme({
    id: "clay",
    label: "Clay",
    description: "Glazed celadon-sage & fired terracotta studio with warm stoneware panes and Geist Mono.",
    group: THEME_GROUP_OTHER,
    // Geist Mono for the whole screen unless the person picks another font.
    codeFont: "geist",
    page: {
        background: PAPER,
        foreground: INK,
        overlayBackground: IVORY,
        overlayForeground: INK,
        hintColor: MUTED,
        modalBackdrop: "rgba(22, 30, 27, 0.48)",
        modalBackground: STONE,
        modalBorder: "#b7c3b7",
        modalForeground: INK,
        modalMuted: MUTED,
        modalSelectedBackground: "#d2e4dc",
        modalSelectedBorder: SAGE_ACCENT,
        modalSelectedForeground: "#153329",
    },
    terminal: {
        background: IVORY,
        foreground: INK,
        cursor: SAGE_ACCENT,
        cursorAccent: "#ffffff",
        selectionBackground: "#dce7e1",
        black: INK,
        red: "#b42318",
        green: "#266d42",
        yellow: "#855800",
        blue: "#2b5fa0",
        magenta: "#8446a4",
        cyan: SAGE_ACCENT,
        white: "#525c57",
        brightBlack: MUTED,
        brightRed: "#912018",
        brightGreen: "#1f5a36",
        brightYellow: "#6b4700",
        brightBlue: "#224c80",
        brightMagenta: "#6a3784",
        brightCyan: "#1f473a",
        brightWhite: INK,
    },
    palette: {
        surface: IVORY,
        border: LINE,
        userChat: "#2f3633",
        userChatLabel: "#9a4122",
        activeHighlightBackground: "#dce7e1",
        activeHighlightForeground: INK,
        selectionBackground: "#dce7e1",
        selectionForeground: INK,
        promptCursorBackground: SAGE_ACCENT,
        promptCursorForeground: "#ffffff",
    },
});

export default clayTheme;
