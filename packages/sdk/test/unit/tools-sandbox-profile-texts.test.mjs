/** The two texts of a profile for people: when to choose it, and what to expect. */
import test from "node:test";
import assert from "node:assert/strict";
import {
    MAX_TOOLS_SANDBOX_WHAT_TO_EXPECT_LINES as LINES,
    MAX_TOOLS_SANDBOX_WHAT_TO_EXPECT_LINE_LENGTH as LINE,
    MAX_TOOLS_SANDBOX_WHEN_TO_CHOOSE_LENGTH as CHOOSE,
    buildToolsSandboxProfileSnapshot,
    toPublicToolsSandboxProfile,
    validateToolsSandboxProfile,
} from "../../dist/index.js";

const PROFILE = { profileId: "p1", revision: "r1", label: "Linux", accessSummary: "Your folders", modes: ["dedicated"], available: true, programs: ["git"], supportsBackground: true };
const TEXTS = { whenToChoose: "For builds and tests.", whatToExpect: ["The first command takes about 5 seconds.", "Your folders stay."] };
const validate = (texts) => validateToolsSandboxProfile({ ...PROFILE, ...texts });

test("both texts stay in the profile and in its public form, up to their limits", () => {
    const { whenToChoose, whatToExpect } = toPublicToolsSandboxProfile(validate({ ...TEXTS, agentInstructions: "For the model." }));
    assert.deepEqual({ whenToChoose, whatToExpect }, TEXTS);
    const longest = { whenToChoose: "x".repeat(CHOOSE), whatToExpect: Array(LINES).fill("y".repeat(LINE)) };
    assert.deepEqual(validate(longest), { ...PROFILE, ...longest });
    assert.deepEqual([CHOOSE, LINES, LINE], [300, 8, 200]);
});

test("an empty text counts as none", () => {
    assert.deepEqual(validate({ whenToChoose: "  ", whatToExpect: [] }), PROFILE);
    assert.deepEqual(validate({ whatToExpect: ["", " "] }), PROFILE);
    assert.deepEqual(validate({ whatToExpect: [" One. ", ""] }).whatToExpect, ["One."]);
});

for (const [what, texts, message] of [
    ["another type", { whenToChoose: 1 }, /whenToChoose must be a string/],
    ["null", { whenToChoose: null }, /whenToChoose must be a string/],
    ["a text that is too long", { whenToChoose: "x".repeat(CHOOSE + 1) }, /whenToChoose must be at most 300 characters/],
    ["a line break", { whenToChoose: "One.\nTwo." }, /whenToChoose must not contain line breaks or control characters/],
    ["one text in place of the lines", { whatToExpect: "One." }, /whatToExpect must be an array of strings/],
    ["a line of another type", { whatToExpect: ["One.", 2] }, /whatToExpect\[1\] must be a string/],
    ["a missing line", { whatToExpect: [undefined] }, /whatToExpect\[0\] must be a string/],
    ["too many lines", { whatToExpect: Array(LINES + 1).fill("x") }, /whatToExpect must have at most 8 lines/],
    ["a line that is too long", { whatToExpect: ["x".repeat(LINE + 1)] }, /whatToExpect\[0\] must be at most 200 characters/],
    ["a control character", { whatToExpect: ["One.", "\u001b[31mred"] }, /whatToExpect\[1\] must not contain line breaks or control characters/],
]) test(`refused: ${what}`, () => assert.throws(() => validate(texts), (error) => error.code === "INVALID_INPUT" && message.test(error.message)));

test("the stored snapshot has no text for people", () => {
    assert.deepEqual(buildToolsSandboxProfileSnapshot(validate(TEXTS)), buildToolsSandboxProfileSnapshot(validate({})));
});
