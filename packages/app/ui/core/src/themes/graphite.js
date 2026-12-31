import { createTheme, THEME_GROUP_OTHER } from "./helpers.js";

// Graphite. A quiet desktop-app look: neutral greys, no colour cast, soft
// rounded panes, and one clear accent on the active pane. Geist Mono is the
// default font for the whole screen.
//
// The page is one step darker than the panes, so a pane sits on it without a
// heavy border. The accent is a soft blue, used for links and focus only; the
// send button is white on grey, like the rest of the controls.

const PAGE = "#181818";
const PANE = "#212121";
const RAISED = "#2a2a2a";
const LINE = "#3a3a3a";
const TEXT = "#ececec";
const MUTED = "#a3a3a3";
const BLUE = "#8ab4f8";

const graphiteTheme = createTheme({
    id: "graphite",
    label: "Graphite",
    description: "Neutral greys, soft rounded panes and Geist Mono, like a modern desktop app.",
    group: THEME_GROUP_OTHER,
    // Geist Mono for the whole screen unless the person picks another font.
    codeFont: "geist",
    page: {
        background: PAGE,
        foreground: TEXT,
        overlayBackground: RAISED,
        overlayForeground: TEXT,
        hintColor: MUTED,
        modalBackdrop: "rgba(0, 0, 0, 0.6)",
        modalBackground: RAISED,
        modalBorder: LINE,
        modalForeground: TEXT,
        modalMuted: MUTED,
        modalSelectedBackground: "#404040",
        modalSelectedBorder: "#8c8c8c",
        modalSelectedForeground: "#ffffff",
    },
    terminal: {
        background: PANE,
        foreground: TEXT,
        cursor: "#ececec",
        cursorAccent: PANE,
        selectionBackground: "#3d4a5e",
        black: PAGE,
        red: "#ff7b72",
        green: "#56d364",
        yellow: "#e3b341",
        blue: "#79b8ff",
        magenta: "#d2a8ff",
        cyan: BLUE,
        white: "#c9c9c9",
        brightBlack: MUTED,
        brightRed: "#ffa198",
        brightGreen: "#7ee787",
        brightYellow: "#f2cc60",
        brightBlue: "#a5d0ff",
        brightMagenta: "#e2c5ff",
        brightCyan: "#b3cefb",
        brightWhite: "#ffffff",
    },
    palette: {
        surface: PANE,
        border: LINE,
        userChat: "#d4d4d4",
        userChatLabel: "#ffffff",
        activeHighlightBackground: "#404040",
        activeHighlightForeground: "#ffffff",
        selectionBackground: "#454545",
        selectionForeground: "#ffffff",
        promptCursorBackground: "#ececec",
        promptCursorForeground: PANE,
    },
});

export default graphiteTheme;
