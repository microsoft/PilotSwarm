import { createTheme, THEME_GROUP_OTHER } from "./helpers.js";

// Clay. Kiln Espresso & Sand studio reading room: roasted espresso top banner
// with a fired-sienna horizon rule, warm travertine/sand section headers and
// sidebar, unglazed ivory panes, and architectural warm-sandstone dialogs.
// Geist Mono is the default font for the whole screen.
//
// Status colours hold >= 4.5:1 on ivory and sandstone; green is reserved for
// semantic delivery/running signals so chrome and accents stay in one warm
// earth family without red-vs-green tension.

const PAPER = "#e8e2d8";
const IVORY = "#fcfaf6";
const STONE = "#f6f2eb";
const LINE = "#cfc4b6";
const INK = "#221c18";
const MUTED = "#655950";
const SIENNA_ACCENT = "#8c4627";

const clayTheme = createTheme({
    id: "clay",
    label: "Clay",
    description: "Roasted kiln-espresso & warm travertine-sand studio with bisque bubbles and Geist Mono.",
    group: THEME_GROUP_OTHER,
    // Geist Mono for the whole screen unless the person picks another font.
    codeFont: "geist",
    page: {
        background: PAPER,
        foreground: INK,
        overlayBackground: IVORY,
        overlayForeground: INK,
        hintColor: MUTED,
        modalBackdrop: "rgba(28, 21, 17, 0.48)",
        modalBackground: STONE,
        modalBorder: "#c4b6a6",
        modalForeground: INK,
        modalMuted: MUTED,
        modalSelectedBackground: "#e7dacb",
        modalSelectedBorder: SIENNA_ACCENT,
        modalSelectedForeground: "#221914",
    },
    terminal: {
        background: IVORY,
        foreground: INK,
        cursor: SIENNA_ACCENT,
        cursorAccent: "#ffffff",
        selectionBackground: "#e7dacb",
        black: INK,
        red: "#b42318",
        green: "#266d42",
        yellow: "#805400",
        blue: "#2e5578",
        magenta: "#7d4282",
        cyan: "#355c7d",
        white: "#5c5149",
        brightBlack: MUTED,
        brightRed: "#912018",
        brightGreen: "#1f5a36",
        brightYellow: "#684400",
        brightBlue: "#244461",
        brightMagenta: "#653469",
        brightCyan: "#284863",
        brightWhite: INK,
    },
    palette: {
        surface: IVORY,
        border: LINE,
        userChat: "#2b231e",
        userChatLabel: "#8a4324",
        activeHighlightBackground: "#e7dacb",
        activeHighlightForeground: INK,
        selectionBackground: "#e7dacb",
        selectionForeground: INK,
        promptCursorBackground: SIENNA_ACCENT,
        promptCursorForeground: "#ffffff",
    },
});

export default clayTheme;
