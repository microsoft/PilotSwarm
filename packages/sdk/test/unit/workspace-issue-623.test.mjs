/**
 * Issue #623 regression unit tests:
 *   - getSessionWorkspace isolates all six workspace event types so 250 events
 *     of any one type never push another type out of the window
 *   - canvasWorkspace can read a file in "home" after 250 adopted events
 *   - a held session stays held after 250 adopted events
 *   - sameAdoption is invariant to PostgreSQL JSONB object key ordering
 *
 * Run: node --test packages/sdk/test/unit/workspace-issue-623.test.mjs
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PilotSwarmManagementClient } from "../../dist/management-client.js";
import { extractCanvasAppManifest } from "../../dist/canvas-app-manifest.js";
import { sameAdoption } from "../../dist/workspace-repo-agents.js";

/** Realistic double of cms_get_session_events_before(sessionId, beforeSeq, limit, eventTypes). */
function makeCatalog(events, extra = {}) {
    return {
        getSessionEventsBefore: async (_id, beforeSeq, limit = 1000, types) => {
            const cap = Math.max(1, Math.min(Number(limit ?? 1000), 1000));
            const filtered = events
                .filter((e) => Number(e.seq) < Number(beforeSeq) && (!types || types.includes(e.eventType)))
                .sort((a, b) => Number(a.seq) - Number(b.seq));
            return filtered.slice(-cap);
        },
        ...extra,
    };
}

function makeMgmt(events, { rootPath, html } = {}) {
    const mgmt = new PilotSwarmManagementClient({
        store: "postgres://unused.invalid/db",
        ...(rootPath ? { workspaceFiles: { roots: [{ name: "a", path: rootPath }] } } : {}),
        ...(html ? { artifactStore: { downloadArtifactText: async () => html } } : {}),
    });
    mgmt._started = true;
    const extra = html
        ? {
            getSessionCanvases: async () => [{ slot: 1, latestRev: 1 }],
            getSession: async () => ({ owner: { provider: "test", subject: "alice", displayName: "Alice" } }),
            recordEvents: async () => {},
        }
        : {};
    mgmt._catalog = makeCatalog(events, extra);
    return mgmt;
}

const ev = (seq, eventType, data, extra = {}) => ({ seq, eventType, data, ...extra });
const comparable = (view) => ({
    workspace: view.workspace,
    defaults: view.defaults,
    path: view.path,
    extraPaths: view.extraPaths,
    revision: view.revision,
    turnRevision: view.turnRevision,
    status: view.status,
    heldPrompts: view.heldPrompts,
    lastErrorCode: view.lastError?.code ?? null,
    adopted: view.adopted,
});

describe("issue #623: getSessionWorkspace per-type event isolation", () => {
    let baseDir;
    let rootA;
    let repoDir;
    let logsDir;
    let homeDir;
    const W = { schema: 1, root: "a", folder: "repo", extra: { logs: { root: "a", folder: "logs" } } };
    const DEFAULTS = { workingFolder: null, extra: [{ name: "home", root: "a", folder: "home", home: true }] };
    const ADOPTED = { revision: 1, agents: ["reviewer"], skills: [], skipped: [], personal: { agents: ["summarizer"], skills: [] } };
    const MANIFEST_HTML = `<!doctype html>\n<!-- CANVAS-APP-MANIFEST\n${JSON.stringify({
        name: "notes-viewer",
        workspace: { read: ["work/**", "home/notes/*.md"] },
    })}\n-->\n<html></html>`;

    before(() => {
        baseDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-issue-623-")));
        rootA = path.join(baseDir, "a");
        repoDir = path.join(rootA, "repo");
        logsDir = path.join(rootA, "logs");
        homeDir = path.join(rootA, "home");
        fs.mkdirSync(repoDir, { recursive: true });
        fs.mkdirSync(logsDir, { recursive: true });
        fs.mkdirSync(path.join(homeDir, "notes"), { recursive: true });
        fs.writeFileSync(path.join(rootA, ".pilotswarm-export"), "");
        fs.writeFileSync(path.join(homeDir, "notes", "todo.md"), "- keep folders\n");
    });

    after(() => fs.rmSync(baseDir, { recursive: true, force: true }));

    const folderBaseline = () => [
        ev(1, "session.workspace_changed", { workspace: W, revision: 1, path: null, source: "create" }),
        ev(2, "session.workspace_opened", { revision: 1, path: repoDir, extraPaths: { logs: logsDir } }),
        ev(3, "session.workspace_defaults", DEFAULTS),
        ev(4, "session.turn_started", {}),
        ev(5, "session.workspace_adopted", ADOPTED),
    ];

    it("U1: 250 session.workspace_adopted events after folder events keep the view identical and canvasWorkspace reads home", async () => {
        const base = folderBaseline();
        const baselineView = await makeMgmt(base).getSessionWorkspace("s1");

        const polluted = [
            ...base,
            ...Array.from({ length: 250 }, (_, i) => ev(6 + i, "session.workspace_adopted", ADOPTED)),
            ev(300, "session.canvas_updated", {
                slot: 1,
                rev: 1,
                workspace: extractCanvasAppManifest(MANIFEST_HTML).manifest.workspace,
            }),
        ];
        const mgmt = makeMgmt(polluted, { rootPath: rootA, html: MANIFEST_HTML });
        const pollutedView = await mgmt.getSessionWorkspace("s1");

        assert.deepEqual(comparable(pollutedView), comparable(baselineView));
        assert.equal(pollutedView.path, repoDir);
        assert.deepEqual(pollutedView.extraPaths, { logs: logsDir });
        assert.equal(pollutedView.defaults?.extra?.[0]?.name, "home");

        const read = await mgmt.canvasWorkspace("s1", 1, { op: "read", path: "home/notes/todo.md" });
        assert.equal(Buffer.from(read.contentBase64, "base64").toString("utf8"), "- keep folders\n");
    });

    it("U2a: 250 session.workspace_defaults events preserve workspace, paths, revision, turnRevision, and held", async () => {
        const base = folderBaseline();
        const baselineView = await makeMgmt(base).getSessionWorkspace("s1");
        const events = [...base, ...Array.from({ length: 250 }, (_, i) => ev(6 + i, "session.workspace_defaults", DEFAULTS))];
        assert.deepEqual(comparable(await makeMgmt(events).getSessionWorkspace("s1")), comparable(baselineView));
    });

    it("U2b: 250 session.workspace_available events preserve workspace, defaults, paths, revision, and turnRevision", async () => {
        const base = folderBaseline();
        const baselineView = await makeMgmt(base).getSessionWorkspace("s1");
        const events = [...base, ...Array.from({ length: 250 }, (_, i) => ev(6 + i, "session.workspace_available", { revision: 1 }))];
        assert.deepEqual(comparable(await makeMgmt(events).getSessionWorkspace("s1")), comparable(baselineView));
    });

    it("U2c: 250 session.workspace_unavailable events preserve folders whether resolved or still held", async () => {
        const base = folderBaseline();
        const baselineView = await makeMgmt(base).getSessionWorkspace("s1");
        const resolved = [
            ...base,
            ...Array.from({ length: 250 }, (_, i) => ev(6 + i, "session.workspace_unavailable", { code: "WORKSPACE_NOT_MOUNTED", message: "retry" })),
            ev(260, "session.workspace_available", { revision: 1 }),
        ];
        assert.deepEqual(comparable(await makeMgmt(resolved).getSessionWorkspace("s1")), comparable(baselineView));

        const heldBaseline = [...base, ev(6, "session.workspace_unavailable", { code: "WORKSPACE_NOT_MOUNTED", message: "offline", workerNodeId: "w1" })];
        const held250 = [
            ...base,
            ...Array.from({ length: 250 }, (_, i) => ev(6 + i, "session.workspace_unavailable", { code: "WORKSPACE_NOT_MOUNTED", message: "offline", workerNodeId: "w1" })),
        ];
        assert.deepEqual(
            comparable(await makeMgmt(held250).getSessionWorkspace("s1")),
            comparable(await makeMgmt(heldBaseline).getSessionWorkspace("s1")),
        );
    });

    it("U2d: 250 session.workspace_opened events preserve workspace, defaults, paths, revision, and turnRevision", async () => {
        const base = folderBaseline();
        const baselineView = await makeMgmt(base).getSessionWorkspace("s1");
        const events = [
            ...base,
            ...Array.from({ length: 250 }, (_, i) => ev(6 + i, "session.workspace_opened", { revision: 1, path: repoDir, extraPaths: { logs: logsDir } })),
        ];
        assert.deepEqual(comparable(await makeMgmt(events).getSessionWorkspace("s1")), comparable(baselineView));
    });

    it("U2e: 250 session.workspace_changed events preserve defaults, adopted, turnRevision fallback, and interleaved path order", async () => {
        const base = folderBaseline();
        const changedBaseline = [
            ...base,
            ev(255, "session.workspace_changed", { workspace: W, revision: 251, path: repoDir, extraPaths: { logs: logsDir } }),
        ];
        const changed250 = [
            ...base,
            ...Array.from({ length: 250 }, (_, i) => ev(6 + i, "session.workspace_changed", {
                workspace: W,
                revision: 2 + i,
                path: repoDir,
                extraPaths: { logs: logsDir },
            })),
        ];
        const changedView = await makeMgmt(changed250).getSessionWorkspace("s1");
        assert.deepEqual(comparable(changedView), comparable(await makeMgmt(changedBaseline).getSessionWorkspace("s1")));
        assert.equal(changedView.revision, 251);
        assert.equal(changedView.turnRevision, 1, "turnRevision fallback recovers rev 1 before turn_started");

        // Interleaved changed(rev 1) -> opened(rev 1) -> changed(rev 2) + 250 adopted
        const WPlain = { schema: 1, root: "a", folder: "repo" };
        const interleaved = [
            ev(1, "session.workspace_changed", { workspace: WPlain, revision: 1, path: null, source: "create" }),
            ev(2, "session.workspace_opened", { revision: 1, path: repoDir }),
            ev(3, "session.workspace_changed", { workspace: W, revision: 2, path: null, extraPaths: { logs: logsDir } }),
            ev(4, "session.workspace_defaults", DEFAULTS),
            ...Array.from({ length: 250 }, (_, i) => ev(5 + i, "session.workspace_adopted", ADOPTED)),
        ];
        const interleavedView = await makeMgmt(interleaved).getSessionWorkspace("s1");
        assert.equal(interleavedView.path, repoDir, "opened at rev 1 ran before changed at rev 2");
        assert.deepEqual(interleavedView.extraPaths, { logs: logsDir });
    });

    it("U3: a held session with 250 session.workspace_adopted events after it stays held", async () => {
        const heldEvents = [
            ev(1, "session.workspace_changed", { workspace: W, revision: 1, path: repoDir }),
            ev(2, "session.workspace_defaults", DEFAULTS),
            ev(3, "session.workspace_unavailable", { code: "WORKSPACE_NOT_MOUNTED", message: "mount missing", workerNodeId: "w-1" }, { createdAt: "2026-12-28T00:00:00.000Z" }),
            ev(4, "user.message", { content: "queued prompt", workspaceQueued: true }),
            ...Array.from({ length: 250 }, (_, i) => ev(5 + i, "session.workspace_adopted", ADOPTED)),
        ];
        const view = await makeMgmt(heldEvents).getSessionWorkspace("s1");
        assert.equal(view.status, "unavailable");
        assert.equal(view.lastError?.code, "WORKSPACE_NOT_MOUNTED");
        assert.equal(view.heldPrompts, 1);
        assert.deepEqual(view.workspace, W);
        assert.equal(view.defaults?.extra?.[0]?.name, "home");
    });

    it("U4: sameAdoption is invariant to PostgreSQL JSONB object key ordering in skipped, personal, and loaded", () => {
        const jsOrder = {
            agents: ["reviewer"],
            skills: ["build"],
            skipped: [{ kind: "agent", file: ".github/agents/a.agent.md", name: "a", reason: "pinned model", source: "personal" }],
            personal: { agents: ["summarizer"], skills: ["notes"] },
            loaded: { agents: [], skills: ["custom"] },
        };
        const jsonbOrder = {
            agents: ["reviewer"],
            skills: ["build"],
            skipped: [{ file: ".github/agents/a.agent.md", kind: "agent", name: "a", reason: "pinned model", source: "personal" }],
            personal: { skills: ["notes"], agents: ["summarizer"] },
            loaded: { skills: ["custom"], agents: [] },
        };
        assert.equal(sameAdoption(jsOrder, jsonbOrder), true);
        assert.equal(sameAdoption(jsOrder, { ...jsonbOrder, personal: { skills: ["notes"], agents: ["other"] } }), false);
        assert.equal(sameAdoption(jsOrder, { ...jsonbOrder, loaded: undefined }), false);
    });
});
