// The Workflow specs' page-error filter (test/e2e/page-errors.mjs): it leaves out exactly WebKit's and Chromium's
// ResizeObserver reports and keeps every other page error; both Workflow spec files collect page errors through it only.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { IGNORED_CONSOLE_ERRORS, IGNORED_PAGE_ERRORS, collectConsoleErrors, collectPageErrors, ignoredPageError } from "./e2e/page-errors.mjs";

test("the filter leaves out exactly the two ResizeObserver reports and keeps every other page error", () => {
    assert.deepEqual([...IGNORED_PAGE_ERRORS], [
        "ResizeObserver loop completed with undelivered notifications.",
        "ResizeObserver loop limit exceeded",
    ]);
    const errors = [];
    const listen = collectPageErrors(errors);
    for (const message of [...IGNORED_PAGE_ERRORS, "ResizeObserver loop completed with undelivered notifications",
        "Uncaught ResizeObserver loop limit exceeded", "TypeError: x is undefined", "", "ResizeObserver loop limit exceeded "]) {
        listen({ message });
    }
    assert.deepEqual(errors, ["ResizeObserver loop completed with undelivered notifications", "Uncaught ResizeObserver loop limit exceeded",
        "TypeError: x is undefined", "", "ResizeObserver loop limit exceeded "]);
    assert.equal(ignoredPageError(undefined), false);
});

test("both Workflow spec files collect page errors only through the filter", () => {
    for (const file of ["workflow-tab.spec.mjs", "workflow-session-definitions.spec.mjs"]) {
        const source = fs.readFileSync(new URL(`./e2e/${file}`, import.meta.url), "utf8");
        assert.match(source, /^import \{ collectPageErrors \} from "\.\/page-errors\.mjs";$/m, file);
        const listeners = source.match(/page\.on\("pageerror", [^\n]*\)/g) ?? [];
        assert.ok(listeners.length > 30, `${file}: ${listeners.length}`);
        assert.deepEqual(listeners.filter(line => line !== 'page.on("pageerror", collectPageErrors(errors))'), [], file);
    }
});

// WebKit's console report on the viewport's interactive-widget key (index.html keeps it for Chromium and Android): exactly
// that message is left out; other console errors, near misses and other console types are handled as before.
test("the console filter leaves out exactly WebKit's interactive-widget report and keeps every other console error", () => {
    assert.deepEqual([...IGNORED_CONSOLE_ERRORS], ['Viewport argument key "interactive-widget" not recognized and ignored.']);
    const errors = [];
    const listen = collectConsoleErrors(errors);
    const message = (type, text) => ({ type: () => type, text: () => text });
    for (const [type, text] of [["error", IGNORED_CONSOLE_ERRORS[0]], ["error", 'Viewport argument key "interactive-widget" not recognized'],
        ["error", 'Viewport argument key "user-scalable" not recognized and ignored.'], ["error", "Failed to load resource"],
        ["warning", "anything"], ["error", ` ${IGNORED_CONSOLE_ERRORS[0]}`]]) listen(message(type, text));
    assert.deepEqual(errors, ['console: Viewport argument key "interactive-widget" not recognized',
        'console: Viewport argument key "user-scalable" not recognized and ignored.', "console: Failed to load resource",
        `console:  ${IGNORED_CONSOLE_ERRORS[0]}`]);
    const rerun = fs.readFileSync(new URL("./e2e/workflow-rerun.spec.mjs", import.meta.url), "utf8");
    assert.deepEqual(rerun.match(/page\.on\("console", [^\n]*\)/g), ['page.on("console", collectConsoleErrors(errors))']);
});
