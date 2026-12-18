// A native select's open list stays readable in every theme.
//
// WHY: many portal selects (the canvas picker, for one) are transparent and
// take the theme's foreground colour. Options inherit that colour, but the
// browser draws the open list on its own white background, so in a dark theme
// the canvas names were light grey on white. Headless screenshots do not
// capture a native list, so this checks the colours the list is drawn with,
// counting an unset background as the browser's white.
import { test, expect } from "@playwright/test";
import { startStubServer } from "./stub-server.mjs";
import { listThemes } from "../../../ui/core/src/themes/index.js";

test.use({ browserName: process.env.PS_TEST_BROWSER || "chromium" });

const SESSION = "11111110-2222-3333-4444-555555555550";

for (const { id: themeId } of listThemes()) test(`${themeId}: the canvas picker's options are readable when the list opens`, async ({ page }) => {
    const stub = await startStubServer(0, { sessionCount: 1, themeId });
    try {
        await page.goto(`http://127.0.0.1:${stub.port}/?session=${SESSION}`, { waitUntil: "networkidle" });
        await page.waitForSelector(".ps-panel", { timeout: 20_000 });
        const contrast = await page.evaluate(() => {
            const select = document.createElement("select");
            select.className = "ps-canvas-slot-select";
            for (const label of ["Team board", "Design specs"]) select.append(new Option(label));
            document.querySelector(".ps-panel").append(select);
            const rgb = (value) => {
                const parts = value.match(/[\d.]+/g)?.map(Number) || [];
                return parts.length === 4 && parts[3] === 0 ? [255, 255, 255] : parts.slice(0, 3);
            };
            const luminance = ([r, g, b]) => {
                const c = [r, g, b].map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
                return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
            };
            const style = getComputedStyle(select.options[0]);
            const [a, b] = [luminance(rgb(style.color)), luminance(rgb(style.backgroundColor))];
            return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
        });
        expect(contrast, "option text against the list background (WCAG AA is 4.5)").toBeGreaterThanOrEqual(4.5);
    } finally {
        await new Promise((resolve) => stub.server.close(resolve));
    }
});
