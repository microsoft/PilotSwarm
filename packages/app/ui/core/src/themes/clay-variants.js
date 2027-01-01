import { createTheme, THEME_GROUP_OTHER } from "./helpers.js";

// Temporary Sage & Clay dialog showcase options (Clay 1 – Clay 3) for live
// comparison. All three share the exact Sage & Clay workspace base; only the
// dialog architecture differs, and the chosen winner ships as canonical `clay`.

function makeSageClayDialogVariant({
    id,
    label,
    description,
    modalBg,
    modalBorder,
    modalSelectedBg,
    modalSelectedBorder,
    modalSelectedFg,
}) {
    const pageBg = "#e1e5de";
    const surfaceBg = "#fbfaf6";
    const border = "#c1ccc0";
    const ink = "#1b221f";
    const muted = "#56615c";
    const accent = "#295c4b";
    return createTheme({
        id,
        label,
        description,
        group: THEME_GROUP_OTHER,
        page: {
            background: pageBg,
            foreground: ink,
            overlayBackground: surfaceBg,
            overlayForeground: ink,
            hintColor: muted,
            modalBackdrop: "rgba(22, 30, 27, 0.48)",
            modalBackground: modalBg,
            modalBorder,
            modalForeground: ink,
            modalMuted: muted,
            modalSelectedBackground: modalSelectedBg,
            modalSelectedBorder: modalSelectedBorder,
            modalSelectedForeground: modalSelectedFg,
        },
        terminal: {
            background: surfaceBg,
            foreground: ink,
            cursor: accent,
            cursorAccent: "#ffffff",
            selectionBackground: "#dce7e1",
            black: ink,
            red: "#b42318",
            green: "#266d42",
            yellow: "#855800",
            blue: "#2b5fa0",
            magenta: "#8446a4",
            cyan: accent,
            white: "#525c57",
            brightBlack: muted,
            brightRed: "#912018",
            brightGreen: "#1f5a36",
            brightYellow: "#6b4700",
            brightBlue: "#224c80",
            brightMagenta: "#6a3784",
            brightCyan: "#1f473a",
            brightWhite: ink,
        },
        palette: {
            surface: surfaceBg,
            border,
            userChat: "#2f3633",
            userChatLabel: "#9a4122",
            activeHighlightBackground: "#dce7e1",
            activeHighlightForeground: ink,
            selectionBackground: "#dce7e1",
            selectionForeground: ink,
            promptCursorBackground: accent,
            promptCursorForeground: "#ffffff",
        },
    });
}

// Clay 1 — Dark glazed-pine dialog header + terracotta rule, celadon details well, terracotta CTA.
export const clay1Theme = makeSageClayDialogVariant({
    id: "clay-1",
    label: "Clay 1 — Kiln Pine Dialogs",
    description: "Sage & Clay base with dark glazed-pine dialog headers, celadon detail cards, and terracotta CTAs.",
    modalBg: "#f5f3ec",
    modalBorder: "#9fb0a4",
    modalSelectedBg: "#d2e4dc",
    modalSelectedBorder: "#295c4b",
    modalSelectedFg: "#153329",
});

// Clay 2 — Sun-baked terracotta-bisque dialog header, warm clay row selection, celadon detail card, pine CTA.
export const clay2Theme = makeSageClayDialogVariant({
    id: "clay-2",
    label: "Clay 2 — Terracotta Glaze Dialogs",
    description: "Sage & Clay base with warm terracotta-bisque dialog headers, celadon detail cards, and glazed-pine CTAs.",
    modalBg: "#f8f4ed",
    modalBorder: "#ccb2a1",
    modalSelectedBg: "#f5dfd1",
    modalSelectedBorder: "#a84320",
    modalSelectedFg: "#591f0c",
});

// Clay 3 — Glazed celadon-sage dialog header + terracotta rim, warm bisque-clay detail card, terracotta CTA.
export const clay3Theme = makeSageClayDialogVariant({
    id: "clay-3",
    label: "Clay 3 — Sage & Bisque Dialogs",
    description: "Sage & Clay base with celadon-sage dialog headers, warm bisque detail cards, and terracotta CTAs.",
    modalBg: "#f5f2ea",
    modalBorder: "#b7c3b7",
    modalSelectedBg: "#d2e4dc",
    modalSelectedBorder: "#295c4b",
    modalSelectedFg: "#153329",
});
