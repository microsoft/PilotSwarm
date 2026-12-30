// The portal's code font: the monospace face used for code, the transcript and
// every technical surface. A person picks it in Settings › Appearance:
//
//   "theme"     the theme's own choice (the default)
//   "jetbrains" JetBrains Mono, bundled with the portal
//   "geist"     Geist Mono, bundled with the portal
//   "system"    the system monospace stack the portal always used
//
// A theme may name a bundled font with `codeFont`; otherwise it keeps the system stack.

export const CODE_FONT_CHOICES = Object.freeze(["theme", "jetbrains", "geist", "system"]);
export const DEFAULT_CODE_FONT = "theme";

/** A stored choice, or null when the value is not one of the choices. */
export function normalizeCodeFont(value) {
    return CODE_FONT_CHOICES.includes(value) ? value : null;
}

/** An explicit choice wins over the theme's default. */
export function resolveCodeFont(choice, theme) {
    const picked = normalizeCodeFont(choice) || DEFAULT_CODE_FONT;
    if (picked !== "theme") return picked;
    const font = normalizeCodeFont(theme?.codeFont);
    return font && font !== "theme" ? font : "system";
}
