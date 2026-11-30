import { contrastRatio } from "./helpers.js";

// Colours for code and plain-text files in the portal (the Workspace tab's
// editor and its markdown preview), from the theme's own palette. A colour is
// used only when it is readable on the theme's panel (palette.surface, what the
// side pane is painted with): 4.5:1, the WCAG bar for body text. Otherwise the
// next one in its list, and in the end the theme's text colour.
export const CODE_COLOR_MIN_CONTRAST = 4.5;

// Where each role looks, in order: a palette colour, or a terminal bright colour.
const CANDIDATES = {
    keyword: ["palette.magenta", "terminal.brightMagenta", "palette.blue", "terminal.brightBlue"],
    string: ["palette.green", "terminal.brightGreen"],
    number: ["palette.yellow", "terminal.brightYellow", "palette.cyan"],
    function: ["palette.blue", "terminal.brightBlue", "palette.cyan", "terminal.brightCyan"],
    type: ["palette.cyan", "terminal.brightCyan", "palette.yellow", "terminal.brightYellow"],
    property: ["palette.cyan", "terminal.brightCyan", "palette.blue", "terminal.brightBlue"],
    variable: ["palette.yellow", "terminal.brightYellow", "palette.red", "terminal.brightRed"],
    comment: ["palette.gray", "terminal.brightBlack"],
    heading: ["palette.cyan", "terminal.brightCyan", "palette.blue", "terminal.brightBlue"],
    link: ["palette.cyan", "terminal.brightCyan", "palette.blue", "terminal.brightBlue"],
    invalid: ["palette.red", "terminal.brightRed"],
    inserted: ["palette.green", "terminal.brightGreen"],
    deleted: ["palette.red", "terminal.brightRed"],
};

export const CODE_COLOR_ROLES = Object.freeze(Object.keys(CANDIDATES));

function pick(theme, ref) {
    const [group, key] = ref.split(".");
    return theme?.[group]?.[key];
}

/** The readable colour for each role, for one theme: { keyword: "#…", … }. */
export function themeCodeColors(theme) {
    const text = theme?.palette?.foreground || theme?.page?.foreground || "#ffffff";
    const panel = theme?.palette?.surface || theme?.page?.background;
    const readable = (colour) => {
        const ratio = contrastRatio(colour, panel);
        return ratio !== null && ratio >= CODE_COLOR_MIN_CONTRAST;
    };
    const out = {};
    for (const [role, refs] of Object.entries(CANDIDATES)) {
        out[role] = refs.map((ref) => pick(theme, ref)).find((colour) => colour && readable(colour)) ?? text;
    }
    return out;
}
