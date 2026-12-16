/**
 * setSessionModel reasoning-effort contract (source-level, in the style of
 * lossy-handoff-observability.test.js).
 *
 * A model switch WITHOUT an explicit reasoning effort must preserve a
 * compatible current effort. Runtime 1.0.112 refuses an incompatible inherited
 * effort or context tier, so management-client clears/re-targets only that
 * stale value. It must not inject a descriptor default for a compatible switch.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "vitest";
import { assert, assertIncludes } from "../helpers/assertions.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = fs.readFileSync(
    path.resolve(__dirname, "../../src/management-client.ts"),
    "utf8",
);
const LIFECYCLE_SRC = fs.readFileSync(path.resolve(__dirname, "../../src/orchestration/lifecycle.ts"), "utf8");
const PROXY_SRC = fs.readFileSync(path.resolve(__dirname, "../../src/session-proxy.ts"), "utf8");

describe("setSessionModel reasoning-effort contract", () => {
    it("preserves a compatible effort and writes only for explicit or stale input", () => {
        assertIncludes(
            SRC,
            'const hasExplicitEffort = !!opts && "reasoningEffort" in opts;',
            "setSessionModel must distinguish an explicit caller option",
        );
        assertIncludes(
            SRC,
            "const writesReasoningEffort = hasExplicitEffort || currentEffortIsUnsupported || sendsCatalogSettings;",
            "a compatible omitted setting stays absent; an incompatible inherited setting is corrected",
        );
        assertIncludes(
            SRC,
            "...(writesReasoningEffort ? { reasoningEffort: nextReasoningEffort } : {})",
            "the set_model args omit a compatible setting and carry a required correction",
        );
    });

    it("never falls back to the model descriptor's default effort on switch", () => {
        // The regression pattern: `: (match.defaultReasoningEffort ?? null)`
        // as the else-branch of the effort resolution inside setSessionModel.
        const setModelBlock = SRC.slice(
            SRC.indexOf("async setSessionModel("),
            SRC.indexOf("async setSessionModel(") + 2500,
        );
        assert(
            !setModelBlock.includes("match.defaultReasoningEffort"),
            "setSessionModel must not inject the descriptor's defaultReasoningEffort when the caller omitted effort",
        );
    });

    it("clears an inherited context tier only when the target model cannot use it", () => {
        assertIncludes(
            SRC,
            "const writesContextTier = hasExplicitContextTier || currentTierIsUnsupported || sendsCatalogSettings;",
            "a compatible tier remains preserved and a tier-less target is explicitly cleared",
        );
        assertIncludes(
            SRC,
            "...(writesContextTier ? { contextTier: nextContextTier } : {})",
            "the command carries the clear/default only when the inherited tier changed compatibility",
        );
    });

    it("sends the catalog's effort and tier for a session moved off a deleted provider", () => {
        // The orchestration keeps its own (deleted model's) settings for an omitted value.
        const start = SRC.indexOf("async setSessionModel(");
        const setModelBlock = SRC.slice(start, SRC.indexOf("\n    }\n", start));
        assertIncludes(
            setModelBlock,
            "const catalogRow = await this._catalog!.getSession(sessionId);",
            "one required catalog read, not a best-effort second read",
        );
        assertIncludes(
            setModelBlock,
            "const sendsCatalogSettings = catalogRow.modelResolutionSource === PROVIDER_REMOVED_MODEL_SOURCE;",
            "setSessionModel must recognize a session that a provider delete moved",
        );
        assertIncludes(
            setModelBlock,
            "const currentEffort = (catalogRow.reasoningEffort ?? null) as ReasoningEffort | null;",
            "the effort comes from the same read as the source",
        );
        assertIncludes(
            setModelBlock,
            "const currentTier = (catalogRow.contextTier ?? null) as ContextTier | null;",
            "the tier comes from the same read as the source",
        );
        assertIncludes(
            setModelBlock,
            ": sendsCatalogSettings ? currentEffort : undefined;",
            "a moved session's switch carries the catalog effort, or an explicit clear",
        );
        assertIncludes(
            setModelBlock,
            ": sendsCatalogSettings ? currentTier : undefined;",
            "a moved session's switch carries the catalog tier, or an explicit clear",
        );
        assert(!/session\.(reasoningEffort|contextTier)/.test(setModelBlock),
            "the settings must not come from the earlier session view");
    });

    it("gates image attachments and records metrics with the model the turn runs on", () => {
        // A provider delete moves only the catalog row; the orchestration's copy can name a deleted provider.
        assertIncludes(PROXY_SRC, "getModelVisionInfo(runConfig.model, {",
            "the vision gate must use the catalog-adopted model");
        assertIncludes(PROXY_SRC, 'const failedModel = visionInfo?.modelId || runConfig.model || "current model";',
            "a failed vision lookup must name the catalog-adopted model");
        assertIncludes(PROXY_SRC, "model: turnTelemetry.observedModel ?? runConfig.model ?? null,",
            "turn metrics must name the catalog-adopted model");
        const adoption = PROXY_SRC.slice(PROXY_SRC.indexOf("runConfig.model = catalogSessionRow.model;"));
        assertIncludes(adoption.slice(0, adoption.indexOf("\n        }\n")), '"pilotswarm.model": runConfig.model,',
            "the turn span must be relabeled with the catalog-adopted model where it is adopted");
        assertIncludes(PROXY_SRC, '{ "pilotswarm.reasoning_effort": runConfig.reasoningEffort ?? "" }',
            "the turn span must carry the catalog-adopted effort, or an empty one when it was cleared");
        assert(!PROXY_SRC.includes("getModelVisionInfo(input.config.model"),
            "the vision gate must not use the orchestration's copy of the model");
    });

    it("persists model, effort, context tier, and switch source together", () => {
        assertIncludes(LIFECYCLE_SRC, "newContextTier,", "set_model passes the resolved context tier to persistence");
        assertIncludes(LIFECYCLE_SRC, 'String(cmdMsg.args?.source ?? "user")', "set_model passes the switch source to persistence");
        assertIncludes(PROXY_SRC, "contextTier: input.contextTier ?? null", "the activity persists context tier");
        assertIncludes(PROXY_SRC, 'modelResolutionSource: input.source ?? "model_switch"', "the activity persists source");
    });
});
