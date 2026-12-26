/**
 * Requirement 1: PilotSwarm owns the notion of a logical identity; a deployment owns the exact ones. PilotSwarm therefore
 * never names or describes a deployment's identities: labels, descriptions and notices come from the registration.
 *
 * Run: node --test test/unit/identity-neutral-framework.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import {
    registerIdentity, declareNoInteractionPolicy, sealIdentityRegistry, resetIdentityRegistryForTests, ambientProvider, ownerTokenBrokerProvider,
} from "../../dist/identity-registry.js";
import { runAsMeEligibility, runAsMeBlockerSummary } from "../../dist/identity-eligibility.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const OPINION = /\brun[- ]as[- ]me\b|\bas[- ]me\b|\bas you\b|\bas cluster\b|\bcluster identity\b/i;
test.afterEach(() => resetIdentityRegistryForTests());

const alpha = (extra = {}) => ({ id: "alpha", label: "Alpha", provider: ambientProvider(), default: true, policy: { sharing: "allowed" }, ...extra });
const beta = (extra = {}) => ({ id: "beta", label: "Beta", provider: ownerTokenBrokerProvider(), policy: { ownerBound: true, sharing: "private" }, ...extra });
const seal = (...regs) => { for (const reg of regs) registerIdentity(reg); declareNoInteractionPolicy(); return sealIdentityRegistry({ env: {} }); };
const person = { provider: "entra", subject: "p1" };
const ctx = { surface: "portal", route: "discovery", personSignedIn: true, restrictedClient: false };

test("a deployment's own identities are listed with exactly its own words", () => {
    const registry = seal(alpha(), beta({ description: "Beta text.", notice: ["  First line. ", "Second line."] }));
    const { identities } = registry.listBindable(person, ctx);
    assert.deepEqual(identities.map(({ id, label, description, notice }) => ({ id, label, description, notice })), [
        { id: "alpha", label: "Alpha", description: undefined, notice: undefined },
        { id: "beta", label: "Beta", description: "Beta text.", notice: ["First line.", "Second line."] },
    ]);
    assert.ok(!("notice" in identities[0]), "no notice is invented");
    assert.ok(Object.isFrozen(registry.get("beta").notice));
});

test("a malformed notice is refused at registration", () => {
    for (const notice of [[], "text", [""], ["a\nb"], ["x".repeat(201)], [1], Array(7).fill("a")]) {
        resetIdentityRegistryForTests();
        assert.throws(() => seal(alpha(), beta({ notice })), /identity beta: notice must be 1-6 lines/, JSON.stringify(notice));
    }
});

test("why an agent cannot use an identity is told without assuming which identity it is", () => {
    seal(alpha(), beta());
    const flags = { canvas: false, facts: false, canvasKv: false, canvasApps: false, workflows: false, delegatedApp: false, relay: false };
    const agent = { name: "a", tools: ["store_fact", "draw_canvas", "canvas_kv", "publish_canvas_app", "publish_agent_package", "unknown_tool"], mcpServers: ["m"], resolvedMcpServers: ["m"] };
    const result = runAsMeEligibility(agent, { flags, catalog: { m: { type: "http", url: "https://m.invalid", tools: ["*"], identityContexts: [] } } });
    const text = [...result.blockers, ...result.warnings].map((b) => b.reason).join("\n") + "\n" + runAsMeBlockerSummary(result.blockers.map((b) => b));
    assert.ok(result.blockers.length + result.warnings.length > 0, "the case reports something");
    assert.doesNotMatch(text, OPINION);
});

test("no shipped PilotSwarm string names or assumes a deployment's identity", () => {
    const files = execFileSync("git", ["ls-files", "packages/sdk", "packages/app"], { cwd: root, encoding: "utf8", maxBuffer: 1e8 }).split("\n")
        .filter((f) => /\.(ts|js|jsx|mjs|tsx)$/.test(f) && !/(^|\/)(tests?|dist|public)\//.test(f) && !/\.d\.ts$/.test(f));
    assert.ok(files.length > 200, `scanned ${files.length} files`);
    const found = [];
    for (const file of files) {
        const source = fs.readFileSync(path.join(root, file), "utf8");
        if (!OPINION.test(source)) continue;
        const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
        (function visit(node) {
            const literal = ts.isStringLiteralLike(node) || ts.isJsxText(node) || ts.isRegularExpressionLiteral(node)
                || node.kind === ts.SyntaxKind.TemplateHead || node.kind === ts.SyntaxKind.TemplateMiddle || node.kind === ts.SyntaxKind.TemplateTail;
            if (literal && OPINION.test(node.getText())) found.push(`${file}:${tree.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${node.getText().slice(0, 100)}`);
            ts.forEachChild(node, visit);
        })(tree);
    }
    assert.deepEqual(found, []);
});
