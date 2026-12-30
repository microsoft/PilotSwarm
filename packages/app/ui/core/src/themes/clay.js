import { createTheme, THEME_GROUP_OTHER } from "./helpers.js";

// Clay. A warm, light reading room: ivory panes on a slightly darker paper
// page, near-black warm text, and a terracotta accent for links, focus, the
// active pane and the send button. Geist Mono is the default font for the
// whole screen.
//
// Status colours are darkened so they hold 3:1 on ivory; red and green keep
// their meaning, and the accent is brown-orange, not red, so Failed still
// reads as Failed.

const PAPER = "#efede4";
const IVORY = "#faf9f5";
const WHITE = "#ffffff";
const LINE = "#dedbd0";
const INK = "#1f1e1d";
const MUTED = "#66655f";
const CLAY = "#a94d2b";

const clayTheme = createTheme({
    id: "clay",
    label: "Clay",
    description: "Warm ivory panes, a terracotta accent and Geist Mono.",
    group: THEME_GROUP_OTHER,
    // Geist Mono for the whole screen unless the person picks another font.
    codeFont: "geist",
    page: {
        background: PAPER,
        foreground: INK,
        overlayBackground: WHITE,
        overlayForeground: INK,
        hintColor: MUTED,
        modalBackdrop: "rgba(31, 30, 29, 0.32)",
        modalBackground: WHITE,
        modalBorder: LINE,
        modalForeground: INK,
        modalMuted: MUTED,
        modalSelectedBackground: "#f6e7df",
        modalSelectedBorder: CLAY,
        modalSelectedForeground: "#7a3418",
    },
    terminal: {
        background: IVORY,
        foreground: INK,
        cursor: CLAY,
        cursorAccent: WHITE,
        selectionBackground: "#f3d9cc",
        black: INK,
        red: "#b42318",
        green: "#2a7548",
        yellow: "#8a5d00",
        blue: "#2e64a8",
        magenta: "#8a4bab",
        cyan: CLAY,
        white: "#57564f",
        brightBlack: MUTED,
        brightRed: "#912018",
        brightGreen: "#22603b",
        brightYellow: "#6e4a00",
        brightBlue: "#244f86",
        brightMagenta: "#6f3b8a",
        brightCyan: "#8f3f22",
        brightWhite: INK,
    },
    palette: {
        surface: IVORY,
        border: LINE,
        userChat: "#3d3c38",
        userChatLabel: "#8f3f22",
        activeHighlightBackground: "#e9e5d9",
        activeHighlightForeground: INK,
        selectionBackground: "#e9e5d9",
        selectionForeground: INK,
        promptCursorBackground: CLAY,
        promptCursorForeground: WHITE,
    },
});

export default clayTheme;
