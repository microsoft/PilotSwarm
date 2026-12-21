// The colours a native select's open list is drawn with stay readable in every theme.
//
// WHY: many portal selects (the canvas picker, for one) are transparent and
// take the theme's foreground colour. Options inherit that colour, but the
// browser draws the open list on its own white background, so in a dark theme
// the canvas names were light grey on white.
//
// SCOPE: this is a CSS regression test. Headless browsers cannot capture or
// open a native list, so it checks the computed colours of options, optgroups
// and disabled options, and the select's color-scheme, which macOS and iOS use
// to draw the list themselves. It does not prove how an OS paints the popup.
import { test, expect } from "@playwright/test";
import { startStubServer } from "./stub-server.mjs";
import { listThemes } from "../../../ui/core/src/themes/index.js";
import { isThemeSurfaceLight } from "../../../ui/core/src/themes/helpers.js";

test.use({ browserName: process.env.PS_TEST_BROWSER || "chromium" });

const SESSION = "11111110-2222-3333-4444-555555555550";

for (const theme of listThemes()) test(`${theme.id}: native select option colours are readable`, async ({ page }) => {
    const stub = await startStubServer(0, { sessionCount: 1, themeId: theme.id });
    try {
        await page.goto(`http://127.0.0.1:${stub.port}/?session=${SESSION}`, { waitUntil: "networkidle" });
        await page.waitForSelector(".ps-panel", { timeout: 20_000 });
        await expect(page.locator("html")).toHaveAttribute("data-ps-theme", theme.id);
        const result = await page.evaluate(() => {
            const parse = (value) => (value.match(/[\d.]+/g) || []).map(Number);
            const luminance = ([r, g, b]) => {
                const c = [r, g, b].map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
                return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
            };
            // Text is composited over its background, the background over the browser's white list.
            const over = ([r, g, b, a = 1], [br, bg, bb]) => [r * a + br * (1 - a), g * a + bg * (1 - a), b * a + bb * (1 - a)];
            const measure = (element) => {
                const style = getComputedStyle(element);
                const background = parse(style.backgroundColor);
                const ground = over(background, [255, 255, 255]);
                const text = over(parse(style.color), ground);
                const [a, b] = [luminance(text), luminance(ground)];
                return { color: style.color, opaque: (background[3] ?? 1) === 1, contrast: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) };
            };
            const build = (className) => {
                const select = document.createElement("select");
                select.className = className;
                select.append(new Option("Project board"));
                const disabled = new Option("Archived");
                disabled.disabled = true;
                select.append(disabled);
                const group = document.createElement("optgroup");
                group.label = "Older";
                group.append(new Option("Roadmap"));
                select.append(group);
                document.querySelector(".ps-panel").append(select);
                return {
                    scheme: getComputedStyle(select).colorScheme,
                    option: measure(select.options[0]),
                    disabled: measure(select.options[1]),
                    optgroup: measure(group),
                };
            };
            return { canvas: build("ps-canvas-slot-select"), workflow: build("ps-workflow-input") };
        });
        const scheme = isThemeSurfaceLight(theme) ? "light" : "dark";
        for (const [name, select] of Object.entries(result)) {
            expect(select.scheme, `${name} select color-scheme`).toBe(scheme);
            expect(select.disabled.color, `${name} disabled option is muted, not the enabled colour`).not.toBe(select.option.color);
            for (const part of ["option", "disabled", "optgroup"]) {
                expect(select[part].opaque, `${name} ${part} has its own background`).toBe(true);
                expect(select[part].contrast, `${name} ${part} text against the list background (WCAG AA is 4.5)`).toBeGreaterThanOrEqual(4.5);
            }
        }
    } finally {
        await new Promise((resolve) => stub.server.close(resolve));
    }
});
