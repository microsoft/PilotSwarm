/**
 * PRV-06: a deployment-configured browser credential adapter that fails to load fails closed for its provider.
 * The page never falls back to the signed-in provider's own sign-in for that provider's targets.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { browserDelegatedCredentialAdapter } from "pilotswarm/ui-core";
import { loadBrowserDelegatedCredentialAdapters } from "../src/browser-credential-adapter-loader.js";

test("PRV-06 a configured adapter that fails to import, has no default export or collides refuses its provider", async () => {
    const good = async (target) => ({ value: `ok:${target.provider}` });
    await loadBrowserDelegatedCredentialAdapters({
        "prv-ok": "/ok.mjs",
        "prv-throws": "/throws.mjs",
        "prv-nodefault": "/nodefault.mjs",
        "prv-ok-again": "/ok.mjs",
    }, async (url) => {
        if (url === "/throws.mjs") throw new Error("network down");
        if (url === "/nodefault.mjs") return { notDefault: good };
        return { default: good };
    });
    assert.equal(browserDelegatedCredentialAdapter("prv-ok"), good, "a loaded adapter serves its provider");
    // A second configuration of an already-registered provider collides: that provider refuses from now on.
    await loadBrowserDelegatedCredentialAdapters({ "prv-ok-again": "/ok.mjs" }, async () => ({ default: good }));
    for (const provider of ["prv-throws", "prv-nodefault", "prv-ok-again"]) {
        const adapter = browserDelegatedCredentialAdapter(provider);
        assert.equal(typeof adapter, "function", `${provider}: a refusing adapter, not a fallback to portal sign-in`);
        await assert.rejects(
            adapter({ provider, request: { opaque: 1 } }, { interactive: true }),
            (err) => err?.errorCode === "sign_in_unavailable" && !/network down/.test(String(err?.message)),
            provider,
        );
    }
    assert.equal(browserDelegatedCredentialAdapter("prv-unconfigured"), null, "an unconfigured provider keeps the default path");
});
