# Shareable `md-viewer` via `canvas-artifact` and Live Artifacts

> [!NOTE]
> **Status:** IMPLEMENTED — 2026-12-17 (PilotSwarm part, issue 560) · **Pinned `microsoft/PilotSwarm` `main`:** `f4e27c69d` (`v0.8.26+2`)
>
> The PilotSwarm rows of section 7.5 are implemented. The `md-viewer` `1.5.0` rows (sections 7.3 and 7.4) belong to the published app and are a follow-up.

When a session owner shares a Markdown viewer canvas with a colleague, every tab backed by a session folder fails to load. The colleague sees a workspace permission warning even when granted session `read` or `write` access. This design keeps canvases private by default and adds a read-only, single-session `canvas-artifact` bridge with `UNLOGGED` live reload. The wire shape also leaves room for a later one-artifact-to-many-session-canvases model.

---

## 1. Goals and Non-Goals

This change separates private workspace browsing from intentional document sharing on a session canvas. It reuses existing artifact authorization and the ephemeral live plane with zero SQL schema migrations.

| Scope | Decision |
|---|---|
| **Default privacy** | Default Markdown viewer tabs to `path`-only (private to the session owner). Never copy workspace files into artifacts until requested. |
| **Shareable mode (`v1`)** | Add a read-only, single-session `canvas-artifact` `postMessage` bridge (`read` + `watch`) so signed-in `read` and `write` viewers can load session artifacts. |
| **Live reload** | Trigger reloads via `app/doc/<id>.sha256` updates or on-demand `publishLive(sessionId, "artifacts", { patch })` signals on `UNLOGGED` `live_state`. |
| **Workspace-aware upload** | Allow `write_artifact({ fromFile })` and `read_artifact({ toFile })` inside the calling session's own attached workspace folders. |
| **Viewer UX & card** | Show an `Owner-only` or `Shareable` pill with sharing instructions, and document `CanvasArtifact()` in the `canvas-apps` skill. |
| **Non-goals (`v1`)** | Cross-session artifact watching (`v2` roadmap in Section 8), collaborator writes to session folders, and artifact reads on anonymous public links. |

---

## 2. Background and Glossary

PilotSwarm renders each session canvas inside a sandboxed `<iframe sandbox="allow-scripts">` with an opaque `null` origin. The iframe holds no cookies or tokens, and `origin: null` blocks a credentialed same-origin `fetch()` to the portal API. So every read of an authenticated session artifact goes through `parent.postMessage` in the portal.

| Term | Meaning |
|---|---|
| **`canvas-ws`** | Existing `postMessage` bridge for session folders (`work/`, `home/`, `shared/`), gated by `session:files` (owner only). |
| **`canvas-kv`** | Per-slot PostgreSQL key-value store (`app/*`, `cfg/*`, `ui/*`, `req/*`, `evt/*`), readable by all canvas viewers (`<= 16 KB` per key). |
| **`canvas-artifact`** | Proposed read-only `postMessage` bridge that reads one named text artifact from the current session via `session:read`. |
| **`artifacts` live topic** | Proposed `publishLive` topic on `UNLOGGED` `live_state` merging `{ [filename]: sha256 }` via `patch` after each artifact upload. |
| **Private tab** | An `app/doc/<id>` entry with `path` only; readable by the session owner through `canvas-ws`. |
| **Shareable tab** | An `app/doc/<id>` entry carrying `artifact: "mdv-<id>.md"` and `sha256` (or inline `content <= 14 KB` for tiny scratch notes). |

---

## 3. Repro Today

One scenario shows what breaks when a session owner shares a multi-tab report from a session with no repository clone attached.

| Step | Actor | Action | Observed Result |
|---|---|---|---|
| 1 | Agent | Writes `test-landscape-20261216/v2/report/01-overview.md` (`19 KB`) in owner home (`work/`). | File exists on the shared workspace volume. |
| 2 | Agent | Draws `apps/md-viewer` and writes `app/doc/01-overview` with `{ title, path: "work/.../01-overview.md" }`. | Owner sees the rendered Markdown tab with live reload. |
| 3 | Owner | Grants colleague `read` or `write` access to the session and shares the session link. | Colleague opens the session and sees the `md-viewer` shell and tab bar. |
| 4 | Colleague | `md-viewer` calls `ws.readText("work/.../01-overview.md")` via `canvas-ws`. | Server checks `session:files`, sees `viewerIsOwner === false`, and returns `403`. |
| 5 | Colleague | `md-viewer` checks `doc.content` (`undefined`) and renders a fallback block. | **Wrong UX:** `Could not read workspace file "...": Only the session's owner can see its folders.` |

---

## 4. Why It Happens

Session folders include the owner's durable home folder, so `session:files` refuses non-owners—including `write` collaborators and admins. Meanwhile, session artifacts already follow `session:read`, but the portal's canvas host exposes no `postMessage` bridge to read them, and `app/doc/<id>` caps inline `content` at `14 KB`.

<svg viewBox="0 0 860 276" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Current architecture showing the session:files wall and unreachable artifacts">
  <rect x="0" y="0" width="860" height="276" rx="10" fill="#0d1117" stroke="#30363d" stroke-width="1"/>
  <text x="20" y="28" fill="#e6edf3" font-family="system-ui, sans-serif" font-size="13" font-weight="700">Today: Sandboxed Canvas Bridges vs. Session Folder Boundary</text>
  <rect x="20" y="46" width="230" height="210" rx="8" fill="#161b22" stroke="#58a6ff" stroke-width="1.5"/>
  <text x="36" y="70" fill="#58a6ff" font-family="ui-monospace, monospace" font-size="12" font-weight="700">Canvas Iframe (md-viewer)</text>
  <text x="36" y="90" fill="#8b949e" font-family="system-ui, sans-serif" font-size="11">sandbox="allow-scripts" (origin: null)</text>
  <text x="36" y="108" fill="#8b949e" font-family="system-ui, sans-serif" font-size="11">No cookies · No credentialed fetch()</text>
  <rect x="36" y="124" width="198" height="34" rx="5" fill="#0d1117" stroke="#30363d"/>
  <text x="46" y="145" fill="#e6edf3" font-family="ui-monospace, monospace" font-size="11">1. canvas-kv (get app/doc/*)</text>
  <rect x="36" y="168" width="198" height="34" rx="5" fill="#0d1117" stroke="#d29922"/>
  <text x="46" y="189" fill="#d29922" font-family="ui-monospace, monospace" font-size="11">2. canvas-ws (read work/...)</text>
  <rect x="36" y="212" width="198" height="30" rx="5" fill="#0d1117" stroke="#30363d" stroke-dasharray="4 3"/>
  <text x="46" y="231" fill="#8b949e" font-family="ui-monospace, monospace" font-size="11">3. canvas-artifact (missing)</text>
  <rect x="310" y="46" width="240" height="210" rx="8" fill="#161b22" stroke="#30363d" stroke-width="1.5"/>
  <text x="326" y="70" fill="#e6edf3" font-family="ui-monospace, monospace" font-size="12" font-weight="700">Portal Parent (CanvasFrame)</text>
  <rect x="326" y="118" width="208" height="42" rx="5" fill="#0d1117" stroke="#3fb950"/>
  <text x="336" y="136" fill="#3fb950" font-family="ui-monospace, monospace" font-size="11">GET /canvas-kv (canvas:read)</text>
  <text x="336" y="152" fill="#8b949e" font-family="system-ui, sans-serif" font-size="10.5">Owner + Read + Write allowed (16 KB cap)</text>
  <rect x="326" y="168" width="208" height="42" rx="5" fill="#0d1117" stroke="#f85149"/>
  <text x="336" y="186" fill="#f85149" font-family="ui-monospace, monospace" font-size="11">POST /canvas-workspace</text>
  <text x="336" y="202" fill="#f85149" font-family="system-ui, sans-serif" font-size="10.5">session:files = viewerIsOwner ONLY</text>
  <rect x="326" y="216" width="208" height="30" rx="5" fill="#0d1117" stroke="#30363d" stroke-dasharray="4 3"/>
  <text x="336" y="235" fill="#8b949e" font-family="system-ui, sans-serif" font-size="10.5">No postMessage handler for artifacts</text>
  <rect x="610" y="46" width="230" height="96" rx="8" fill="#161b22" stroke="#f85149" stroke-width="1.5"/>
  <text x="626" y="70" fill="#e6edf3" font-family="ui-monospace, monospace" font-size="12" font-weight="700">Owner Home / Repo PVC</text>
  <text x="626" y="92" fill="#3fb950" font-family="system-ui, sans-serif" font-size="11">Owner: 200 OK (up to 1 MB)</text>
  <text x="626" y="112" fill="#f85149" font-family="system-ui, sans-serif" font-size="11">Colleague: 403 Forbidden</text>
  <text x="626" y="130" fill="#8b949e" font-family="system-ui, sans-serif" font-size="10.5">"Only the session's owner..."</text>
  <rect x="610" y="160" width="230" height="96" rx="8" fill="#161b22" stroke="#30363d" stroke-dasharray="5 3" stroke-width="1.5"/>
  <text x="626" y="184" fill="#e6edf3" font-family="ui-monospace, monospace" font-size="12" font-weight="700">Session Artifacts Store</text>
  <text x="626" y="204" fill="#3fb950" font-family="system-ui, sans-serif" font-size="11">Already gated on session:read</text>
  <text x="626" y="222" fill="#8b949e" font-family="system-ui, sans-serif" font-size="10.5">Blocks base-instructions-*.md</text>
  <text x="626" y="240" fill="#d29922" font-family="system-ui, sans-serif" font-size="10.5">Unreachable from canvas iframe</text>
  <line x1="234" y1="141" x2="320" y2="141" stroke="#3fb950" stroke-width="1.5"/>
  <polygon points="326,141 318,137 318,145" fill="#3fb950"/>
  <line x1="234" y1="185" x2="320" y2="185" stroke="#d29922" stroke-width="1.5"/>
  <polygon points="326,185 318,181 318,189" fill="#d29922"/>
  <line x1="534" y1="185" x2="604" y2="104" stroke="#f85149" stroke-width="1.5"/>
  <polygon points="610,100 601,102 606,109" fill="#f85149"/>
</svg>

---

## 5. The Fix on the Same Repro

By default, agents keep tabs private (`path` only), and `md-viewer` shows an `Owner-only` pill explaining how to share. When the user asks to make the canvas shareable, the agent streams each tab's file into a session artifact (`mdv-<id>.md`) and updates `app/doc/<id>` with `{ artifact, sha256 }`.

| Step | Actor | Action | Observed Result |
|---|---|---|---|
| 1–2 | Agent | Draws `md-viewer` and seeds `app/doc/01-overview` with `path` only (default). | Owner sees rendered doc + **`Owner-only`** pill: *"Ask me to make this canvas shareable."* |
| 3 | Colleague | Opens the shared session before sharing is enabled. | Sees clean callout: *"Stored in the owner's private workspace — ask the owner or agent to make this canvas shareable."* |
| 4 | Owner | Tells the agent in chat (or clicks **Make shareable**): *"Make the canvas shareable."* | Agent runs `write_artifact({ fromFile, filename: "mdv-01-overview.md", pin: true })` (zero payload tokens). |
| 5 | Agent | Updates `app/doc/01-overview` with `{ title, path, artifact: "mdv-01-overview.md", sha256 }`. | `pg_notify` pushes `canvas-kv-change` in `~50 ms`; topbar badge flips to **`Shareable`**. |
| 6 | Colleague | `md-viewer` sees `me.relation !== "owner"` + `doc.artifact`, skips `canvas-ws`, and calls `canvas-artifact { op: "read" }`. | **Right result:** Portal checks `session:read`, returns UTF-8 Markdown, and renders the tab. |
| 7 | Agent (later) | Re-generates `mdv-01-overview.md` via `write_artifact` (even if it forgets `canvas_kv put`). | `write_artifact` calls `publishLive(sessionId, "artifacts", ...)` -> `UNLOGGED` `live_state` -> `canvas-artifact-change` reloads the tab in place. |

<svg viewBox="0 0 880 370" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="End-to-end target architecture for shareable md-viewer with canvas-artifact and publishLive">
  <rect x="0" y="0" width="880" height="370" rx="10" fill="#0d1117" stroke="#30363d" stroke-width="1"/>
  <text x="20" y="28" fill="#e6edf3" font-family="system-ui, sans-serif" font-size="13" font-weight="700">End-to-End Flow: Private Default, On-Demand Artifact Share, and Zero-WAL Live Reload</text>
  <rect x="20" y="46" width="250" height="142" rx="8" fill="#161b22" stroke="#58a6ff" stroke-width="1.5"/>
  <text x="34" y="68" fill="#58a6ff" font-family="ui-monospace, monospace" font-size="12" font-weight="700">1. Agent Share / Update Turn</text>
  <text x="34" y="90" fill="#e6edf3" font-family="ui-monospace, monospace" font-size="10.5">write_artifact({ fromFile,</text>
  <text x="34" y="106" fill="#e6edf3" font-family="ui-monospace, monospace" font-size="10.5">  filename: "mdv-01-overview.md" })</text>
  <text x="34" y="126" fill="#8b949e" font-family="system-ui, sans-serif" font-size="10.5">Streams file server-side (0 LLM tokens)</text>
  <text x="34" y="148" fill="#e6edf3" font-family="ui-monospace, monospace" font-size="10.5">canvas_kv put app/doc/01-overview</text>
  <text x="34" y="164" fill="#3fb950" font-family="ui-monospace, monospace" font-size="10.5">  { path, artifact, sha256 }</text>
  <rect x="315" y="46" width="265" height="142" rx="8" fill="#161b22" stroke="#3fb950" stroke-width="1.5"/>
  <text x="330" y="68" fill="#3fb950" font-family="ui-monospace, monospace" font-size="12" font-weight="700">2. Storage + Ephemeral Live Plane</text>
  <rect x="330" y="80" width="235" height="44" rx="5" fill="#0d1117" stroke="#30363d"/>
  <text x="340" y="98" fill="#e6edf3" font-family="ui-monospace, monospace" font-size="10.5">ArtifactStore: mdv-01-overview.md</text>
  <text x="340" y="114" fill="#8b949e" font-family="system-ui, sans-serif" font-size="10">session:read · !isOwnerOnlyArtifact</text>
  <rect x="330" y="132" width="235" height="46" rx="5" fill="#0d1117" stroke="#ffa657"/>
  <text x="340" y="150" fill="#ffa657" font-family="ui-monospace, monospace" font-size="10.5">UNLOGGED live_state ("artifacts")</text>
  <text x="340" y="166" fill="#8b949e" font-family="system-ui, sans-serif" font-size="10">1 row/session · 0 WAL · pg_notify</text>
  <rect x="625" y="46" width="235" height="142" rx="8" fill="#161b22" stroke="#30363d" stroke-width="1.5"/>
  <text x="640" y="68" fill="#e6edf3" font-family="ui-monospace, monospace" font-size="12" font-weight="700">3. Portal WS + HTTP API</text>
  <text x="640" y="92" fill="#58a6ff" font-family="ui-monospace, monospace" font-size="10.5">WS /api/v1/ws</text>
  <text x="640" y="108" fill="#8b949e" font-family="system-ui, sans-serif" font-size="10.5">• canvasLive (kv-change ~50ms)</text>
  <text x="640" y="124" fill="#8b949e" font-family="system-ui, sans-serif" font-size="10.5">• live topic="artifacts" (~50ms)</text>
  <text x="640" y="150" fill="#3fb950" font-family="ui-monospace, monospace" font-size="10.5">GET /sessions/:id/artifacts/</text>
  <text x="640" y="166" fill="#3fb950" font-family="ui-monospace, monospace" font-size="10.5">    :filename/text (session:read)</text>
  <rect x="20" y="218" width="405" height="132" rx="8" fill="#161b22" stroke="#30363d" stroke-width="1.5"/>
  <text x="36" y="242" fill="#e6edf3" font-family="ui-monospace, monospace" font-size="12" font-weight="700">4a. Owner Browser (CanvasFrame -> md-viewer)</text>
  <text x="36" y="266" fill="#3fb950" font-family="system-ui, sans-serif" font-size="11">• Primary read: canvas-ws (live PVC file + disk watch)</text>
  <text x="36" y="286" fill="#8b949e" font-family="system-ui, sans-serif" font-size="11">• Fallback read: canvas-artifact -> doc.content</text>
  <text x="36" y="306" fill="#d29922" font-family="system-ui, sans-serif" font-size="11">• Header pill shows Owner-only or Shareable + 1-click ask</text>
  <text x="36" y="326" fill="#8b949e" font-family="system-ui, sans-serif" font-size="11">• Folder picker (+ Open .md) enabled</text>
  <rect x="455" y="218" width="405" height="132" rx="8" fill="#161b22" stroke="#3fb950" stroke-width="1.5"/>
  <text x="471" y="242" fill="#3fb950" font-family="ui-monospace, monospace" font-size="12" font-weight="700">4b. Colleague Browser (read or write share)</text>
  <text x="471" y="266" fill="#3fb950" font-family="system-ui, sans-serif" font-size="11">• Skips canvas-ws when me.relation !== "owner"</text>
  <text x="471" y="286" fill="#e6edf3" font-family="system-ui, sans-serif" font-size="11">• Reads doc.artifact via canvas-artifact postMessage</text>
  <text x="471" y="306" fill="#ffa657" font-family="system-ui, sans-serif" font-size="11">• Auto-reloads on kv-change OR canvas-artifact-change</text>
  <text x="471" y="326" fill="#8b949e" font-family="system-ui, sans-serif" font-size="11">• Folder picker hidden; private tabs show clean guidance</text>
  <line x1="270" y1="102" x2="309" y2="102" stroke="#58a6ff" stroke-width="1.5"/>
  <polygon points="315,102 307,98 307,106" fill="#58a6ff"/>
  <line x1="270" y1="154" x2="309" y2="154" stroke="#ffa657" stroke-width="1.5"/>
  <polygon points="315,154 307,150 307,158" fill="#ffa657"/>
  <line x1="580" y1="115" x2="619" y2="115" stroke="#3fb950" stroke-width="1.5"/>
  <polygon points="625,115 617,111 617,119" fill="#3fb950"/>
  <line x1="742" y1="188" x2="660" y2="214" stroke="#3fb950" stroke-width="1.5"/>
  <polygon points="654,216 663,217 660,210" fill="#3fb950"/>
  <line x1="680" y1="188" x2="260" y2="214" stroke="#58a6ff" stroke-width="1.5"/>
  <polygon points="254,215 263,218 262,210" fill="#58a6ff"/>
</svg>

---

## 6. Cases Not Covered

Four cases stay outside this change by design, each with a clear boundary.

| Case | Behavior and Example |
|---|---|
| **Anonymous public share links** (`?canvasShare=<token>`) | Public links carry no `session:read` principal and block `subscribeLive`. Only tabs with inline `content <= 14 KB` render on anonymous links. |
| **Unpublished local disk edits** | If the agent edits `report/01-overview.md` via `edit` without re-running `write_artifact`, the owner sees the edit live while collaborators see the last published artifact. |
| **Relative links to unshared files** | Clicking `[Appendix](./02-appendix.md)` switches tabs if `02-appendix` is already open; non-owners cannot browse arbitrary neighbor files on disk. |
| **Binary or reserved artifacts** | `canvas-artifact` serves UTF-8 text only (`ARTIFACT_IS_BINARY` refuses binaries) and refuses `base-instructions-*.md` and `canvas*.html` slot shells. |

---

## 7. Exact Contracts, UX States, and File Ownership

This section defines the wire messages, KV schemas, UX states, and touched source files across PilotSwarm and `md-viewer`.

### 7.1 `canvas-artifact` `postMessage` Contract (`CanvasFrame` <-> Iframe)

In `v1`, `CanvasFrame` ignores any `sessionId` on the message, binds the frame's own `sessionId`, and replies on `event.source`. A page opts into live updates with `op: "watch"`, matching `canvas-ws` so idle sessions open no extra live subscription. A `watch` with `filenames: ["report.md"]` scopes `canvas-artifact-change` messages to those names. An unscoped `watch` hears one `{ type: "canvas-artifact-change", filename, sha256 }` message for each non-reserved, non-owner-only name in the session's live map. A second `watch` from the same page widens its filter, and the page hears the known files again. A `watch` that the page's filter already covers opens no second subscription. It still hears the current digest of each file it names, so a change between a read and that watch is not lost.

```ts
// Iframe -> Parent (v1: single-session read + watch; no list, write, or delete ops)
type CanvasArtifactRequest =
  | {
      type: "canvas-artifact";
      id: number | string;
      op: "read";
      filename: string; // Flat basename; rejects "/", "..", canvas*.html, and base-instructions-*.md
    }
  | {
      type: "canvas-artifact";
      id: number | string;
      op: "watch";
      filename?: string; // Optional: hear only this file (checked like a read's filename)
      filenames?: string[]; // Optional, non-empty: hear only these files; none named hears every announced file
    };

// Parent -> Iframe
type CanvasArtifactResponse =
  | {
      type: "canvas-artifact-result";
      id: number | string;
      ok: true;
      result: { filename: string; text: string; sha256: string; sizeBytes: number } | { watching: true };
    }
  | {
      type: "canvas-artifact-result";
      id: number | string;
      ok: false;
      code: "INVALID_REQUEST" | "FORBIDDEN" | "NOT_FOUND" | "ARTIFACT_IS_BINARY" | "NOT_READY" | "UNAVAILABLE" | "ERROR";
      error: string;
    };

// Parent -> Watching Live Iframe (pushed when live topic "artifacts" updates on this session; only named files for a scoped watch)
type CanvasArtifactChange = {
  type: "canvas-artifact-change";
  filename: string;
  sha256: string;
};

// Parent -> Watching Live Iframe (the live plane is unavailable or access ended; the watch has ended and may be requested again.
// A dropped socket that the portal reconnects from sends nothing: the watch stays, and the reconnect snapshot carries changes.)
type CanvasArtifactError = {
  type: "canvas-artifact-error";
  code: "UNAVAILABLE";
  error: string;
};
```

### 7.2 Ephemeral Live Topic `"artifacts"` (`UNLOGGED` `live_state`)

After `write_artifact` (worker), `uploadArtifactContent` or `copyArtifact` (portal host) writes a non-owner-only, non-canvas-shell artifact, it publishes a `patch` mapping `filename` to `sha256` on topic `"artifacts"`. The portal host's `deleteArtifact` publishes `{ [filename]: null }`. `jsonb_merge_patch` (RFC 7386) then removes the name from the retained map. This frees room in the `256 KiB` row, and a later snapshot never replays the name. The portal forgets the digest, so the same bytes written again are a change. The cap refuses a patch only when the merged JSONB payload would exceed 262,144 bytes. A new digest for a name already in the map has the same length, so it still fits. A refused publish answers `{ refused: true }` and logs one `[artifact-live]` warning. A `copyArtifact` with `expectedSha256` hashes the source bytes that the store read, before it writes them. A mismatch answers 409 `SHA_MISMATCH` and writes nothing. An existing destination keeps its bytes, and nothing is announced. The digest is compared exactly, so a padded or blank value is refused. A value that is not a string is refused too, never coerced. Using `patch` composes concurrent uploads in one turn under `cms_publish_live`'s row lock with zero WAL writes. `HttpApiTransport.subscribeArtifactUpdates(sessionId, handler)` subscribes on demand when a frame calls `watch`. A socket drop that the client reconnects from is not forwarded as `unavailable`. The reconnect resubscribes the topic, and its snapshot announces files changed meanwhile and prunes names deleted meanwhile.

```ts
try {
  const res = await catalog.publishLive(
    sessionId,
    "artifacts",
    { patch: { [metadata.filename]: metadata.sha256 } },
    "artifact-store",
  );
  if (res?.refused) console.warn(`[artifact-live] live_state cap reached for session ${sessionId}`);
} catch {
  // The live plane is a hint; the artifact is stored.
}
```

### 7.3 `md-viewer` `1.5.0` Manifest & Interface Card Update

`md-viewer` adds `responseContract` for the one-click *"Make shareable"* action (`req/<id>` with `op: "share"`). It also adds `artifact` and `sha256` to `app/doc/<id>` and defaults its card recipe to private `path` mode.

```json
{
  "manifestVersion": 1,
  "name": "md-viewer",
  "version": "1.5.0",
  "responseContract": { "actions": { "request": { "id": "string" } } },
  "interface": {
    "keys": [
      {
        "key": "app/doc/<id>",
        "writer": "both",
        "shape": {
          "title": "1. Overview",
          "path": "work/designs/2026-12-16/01-overview.md",
          "artifact": "Optional: mdv-01-overview.md (set only when user asks to share)",
          "sha256": "Optional: sha256 from write_artifact (triggers viewer reload)",
          "order": 1,
          "subtitle": "Optional short caption",
          "content": "Optional inline markdown <=14KB for scratch or public links"
        },
        "note": "DEFAULT TO NON-SHAREABLE (`path` only; do NOT create artifacts unless asked). When the user asks to make the canvas shareable, run `write_artifact({ fromFile, filename: \"mdv-<id>.md\", pin: true })` for each tab and update `app/doc/<id>` with `artifact` and `sha256`."
      }
    ],
    "requests": [
      {
        "op": "share",
        "args": { "docIds": ["01-overview"] },
        "result": { "shared": 1 },
        "note": "Queued when the owner (or a write collaborator) clicks 'Make shareable' in md-viewer: upload each tab's `path` to `mdv-<id>.md` via `write_artifact({ fromFile, pin: true })` and set `artifact` + `sha256` on `app/doc/<id>`."
      }
    ]
  }
}
```

### 7.4 `md-viewer` State & Resolution Table

`md-viewer` computes slot shareability across `sortedDocs()` and picks the load order from `state.me.relation`.

| Viewer Relation | Tab Fields Present | Load Order (`ensureDocLoaded`) | Topbar Share Pill | Sub-Header / Body Behavior |
|---|---|---|---|---|
| **`owner`** | `path` only *(default)* | `ws.readText(path)` | Amber **`Owner-only`** | Clicking pill toggles hint bar: *"Private to you. Ask me to make this canvas shareable"* + **Make shareable** button. |
| **`owner`** | `path` + `artifact` | `ws.readText(path)` -> `art.readText(artifact)` | Green **`Shareable`** *(when all tabs have `artifact` or `content`)* | Owner keeps instant local disk `watch` reload; pill confirms collaborators can read all tabs. |
| **`owner`** | `artifact` only | `art.readText(artifact)` | Green **`Shareable`** | Renders artifact text and reloads on `sha256` or `canvas-artifact-change`. |
| **`collaborator` / `viewer` / `admin`** | `artifact` (with or without `path`) | `art.readText(artifact)` -> `doc.content` *(skips `canvas-ws`)* | Green **`Shareable`** | Folder picker (`+ Open`) hidden; tab renders with zero `403` errors; `.md` download uses loaded Blob. |
| **`collaborator` / `viewer` / `admin`** | `path` only *(unshared)* | Skips `canvas-ws` -> checks `doc.content` -> structured callout | Amber **`Owner-only`** | Shows clean callout explaining the file lives in the owner's private workspace + **Request share** button (if `canWrite` / session writer) or chat prompt. |
| **`link`** (`?canvasShare=`) | `content` vs. no `content` | `doc.content` if set; else link notice | **`Link view`** | Renders inline `content <= 14 KB`; otherwise notes that signed-in session access is required for artifact tabs. |

<svg viewBox="0 0 860 304" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="UX states of md-viewer topbar and non-owner callout">
  <rect x="0" y="0" width="860" height="304" rx="10" fill="#0d1117" stroke="#30363d" stroke-width="1"/>
  <text x="20" y="26" fill="#e6edf3" font-family="system-ui, sans-serif" font-size="13" font-weight="700">md-viewer 1.5.0 UX States: Default Private Pill, Shareable Pill, and Colleague Guidance</text>
  <rect x="20" y="42" width="820" height="74" rx="8" fill="#161b22" stroke="#30363d"/>
  <text x="34" y="64" fill="#e6edf3" font-family="system-ui, sans-serif" font-size="12" font-weight="700">A. Owner View — Default (path-only, non-shareable)</text>
  <rect x="290" y="49" width="22" height="18" rx="9" fill="#1f242d" stroke="#30363d"/>
  <text x="301" y="62" text-anchor="middle" fill="#8b949e" font-family="system-ui, sans-serif" font-size="10" font-weight="600">3</text>
  <rect x="320" y="49" width="96" height="18" rx="9" fill="#2d2208" stroke="#d29922"/>
  <text x="368" y="62" text-anchor="middle" fill="#d29922" font-family="system-ui, sans-serif" font-size="10" font-weight="600">🔒 Owner-only</text>
  <rect x="20" y="76" width="820" height="40" rx="0" fill="#1c1912" stroke="#30363d"/>
  <line x1="21" y1="76" x2="21" y2="116" stroke="#d29922" stroke-width="3"/>
  <text x="34" y="100" fill="#e6edf3" font-family="system-ui, sans-serif" font-size="11">Tabs read from your private session folders. Collaborators cannot view them yet — ask the agent: "make this canvas shareable".</text>
  <rect x="716" y="84" width="110" height="24" rx="5" fill="#1f2937" stroke="#58a6ff"/>
  <text x="771" y="100" text-anchor="middle" fill="#58a6ff" font-family="system-ui, sans-serif" font-size="10.5" font-weight="600">Make shareable</text>
  <rect x="20" y="130" width="820" height="50" rx="8" fill="#161b22" stroke="#30363d"/>
  <text x="34" y="159" fill="#e6edf3" font-family="system-ui, sans-serif" font-size="12" font-weight="700">B. Owner &amp; Colleague View — Shareable (all tabs backed by session artifacts)</text>
  <rect x="492" y="146" width="88" height="18" rx="9" fill="#0d2818" stroke="#3fb950"/>
  <text x="536" y="159" text-anchor="middle" fill="#3fb950" font-family="system-ui, sans-serif" font-size="10" font-weight="600">✓ Shareable</text>
  <text x="594" y="159" fill="#8b949e" font-family="ui-monospace, monospace" font-size="10.5">mdv-01-overview.md · 19.2 KB</text>
  <rect x="20" y="194" width="820" height="94" rx="8" fill="#161b22" stroke="#30363d"/>
  <line x1="36" y1="210" x2="36" y2="272" stroke="#d29922" stroke-width="3"/>
  <text x="50" y="222" fill="#d29922" font-family="system-ui, sans-serif" font-size="12" font-weight="700">C. Colleague View — When Owner Has Not Shared Tabs Yet (replaces raw 403 warning)</text>
  <text x="50" y="244" fill="#e6edf3" font-family="system-ui, sans-serif" font-size="11.5">This tab points to "work/test-landscape-20261216/v2/report/01-overview.md" in the owner's private session folder.</text>
  <text x="50" y="264" fill="#8b949e" font-family="system-ui, sans-serif" font-size="11">Ask the session owner (or ask in chat if you have write access): "Please make the md-viewer canvas shareable."</text>
</svg>

### 7.5 File Ownership

| Scope | File | Responsibility |
|---|---|---|
| `microsoft/PilotSwarm` (PR) | `packages/sdk/src/managed-session.ts` + `packages/sdk/src/artifact-tools.ts` + `packages/sdk/src/worker.ts` | Pass calling session's attached workspace roots to `fromFile`/`toFile`. They include the extra folders that `set_session_workspace` attaches during the turn (`workspaceFileRoots(turnState)`), not the ones it replaces or removes. Refuse a `toFile` that ends in a separator. Resolve each path one component at a time, as POSIX does, with no lexical collapse first. A link is followed before a later `..`, a file before `..` fails as `ENOTDIR`, and a backslash is part of a POSIX name. Check the destination again when the bytes are written (`O_NOFOLLOW`). Pass `catalog`, and call `publishLive(sessionId, "artifacts", { patch })`. |
| `microsoft/PilotSwarm` (PR) | `packages/app/host/src/node-sdk-transport.js` | Publish the same `"artifacts"` live `patch` on portal/HTTP `uploadArtifactContent` and `copyArtifact`, and `{ [filename]: null }` on `deleteArtifact`, through the management client's catalog. `copyArtifact` passes `expectedSha256` to the store unchanged. A refused copy is never announced, and no destination is deleted. |
| `microsoft/PilotSwarm` (PR) | `packages/sdk/api/src/http-api-transport.js` | Add on-demand `subscribeArtifactUpdates(sessionId, handler)` over `api.subscribeLive(sessionId, "artifacts", ...)` without altering `subscribeSession`. A socket drop marked `reconnecting` (`api-client.js`) is not forwarded. |
| `microsoft/PilotSwarm` (PR) | `packages/app/ui/core/src/controller.js` | Expose `subscribeCanvasArtifacts(sessionId, callback)` (ref-counting the transport subscription), invalidate stale file previews, forget deleted names, and offer `registerArtifactInvalidationListener(fn)`. |
| `microsoft/PilotSwarm` (PR) | `packages/app/ui/react/src/web-app.js` + `packages/app/ui/react/src/canvas-artifact-bridge.js` | Handle `payload.type === "canvas-artifact"` (`read` + `watch`, optional `filenames`) in `CanvasFrame`, forward `canvas-artifact-change` to watching live frames, and replay known digests to a covered `watch`. Drop a changed file's cached thumbnail, and read mounted images again (`useArtifactThumbRevision`). A cache eviction frees only the URL that its own download made. |
| `microsoft/PilotSwarm` (PR) | `packages/sdk/src/session-store.ts` + `packages/sdk/src/blob-store.ts` | `copyArtifact` takes `expectedSha256` and compares it with the hash of the downloaded source bytes before the upload. A mismatch throws `SHA_MISMATCH` (409) and writes nothing. |
| `microsoft/PilotSwarm` (PR) | `packages/sdk/api/src/canvas-slots.js` | Export `isReservedCanvasArtifact`: the canvas slot documents that the bridge does not serve and the live topic does not announce. |
| `microsoft/PilotSwarm` (PR) | `packages/sdk/plugins/system/skills/canvas-apps/SKILL.md` | Document `CanvasArtifact()` (`readText`, `readLatest`, a `watch` that hears only its own files, race-safe `follow`), default-private folder tabs, and on-demand artifact sharing. A failed `follow` read is forgotten, and a digest heard again during it is read once more. |
| Consumer Canvas Apps | Published `md-viewer` (`1.5.0`) catalog app & skill | Adopt `CanvasArtifact()`, `Owner-only`/`Shareable` pill, `req/*` `share` doorbell, and updated interface card. |

---

## 8. Future Evolution: One Artifact to Many Session Canvases (`v2`)

In `v1`, every viewer (owner, `read` collaborator, or `write` collaborator) watches artifacts belonging to the **same** session (`S1`), across one or more canvas slots (`1-10`). All viewers subscribe to `S1`'s `"artifacts"` live topic and reload together within `~50 ms`.

The `v1` bridge and transport signatures are shaped to grow into a **many-session-canvases -> one-artifact** model in `v2` without breaking existing apps:

| Aspect | `v1` (This Design) | `v2` Follow-Up |
|---|---|---|
| **Target session** | Implicitly pinned to `CanvasFrame`'s own `sessionId`. | Optional `sessionId` on `canvas-artifact` `read` and `watch` (`subscribeArtifactUpdates(targetSessionId, cb)` already takes `sessionId`). |
| **Confused-deputy guard** | Not needed (`targetSessionId === frameSessionId`). | **Dual `session:read` check:** both the browser viewer and the hosting canvas owner must hold `session:read` on `targetSessionId`. This blocks a shared canvas from reading a viewer's private sessions. |
| **Write concurrency** | Single-session atomic whole-file replacement (`PutBlob` / POSIX `renameSync`) + `patch: { [filename]: sha256 }` live map + `sha256` computed from downloaded bytes. | Optional `expectedSha256` precondition on `write_artifact` / `uploadArtifact` (backed by Azure Blob `ifMatch: etag` and local sidecar lock) if multiple writers update one shared artifact. |

---

## 9. Alternatives, Open Decisions, and Quality Gates

### 9.1 Rejected Alternatives

| Alternative | Why Rejected |
|---|---|
| **`session_canvases.workspace_share` CMS column (`0112`)** | Requires a CMS migration, new authz class, and new REST route just to punch holes into the owner's live home directory. Markdown reports rarely need collaborative disk editing. |
| **Chunking Markdown across `canvas_kv` keys (`app/chunk/<id>/000..N`)** | Burns the `2 MB` / `1,000`-key KV quota and forces multi-key LLM writes. It also duplicates large text in WAL-logged `canvas_kv`. |
| **Durable `session_events` (`session.artifact_updated`)** | Appends a WAL-logged row and index entry on every artifact upload forever, whereas `live_state` is `UNLOGGED` and overwrites a single `~140`-byte row per session. |

### 9.2 Open Decisions

| ID | Question | Options | Recommended Default |
|---|---|---|---|
| **OD-1** | Should `canvas-artifact` require a manifest declaration (`"artifacts": { "read": true }`) or allow exact-filename reads on any canvas in the session? | **A.** Exact-filename `read` allowed for any canvas (no `list` op; blocks `canvas*.html` and `base-instructions-*.md`).<br>**B.** Require `"artifacts": { "read": true }` in `CANVAS-APP-MANIFEST`. | **Option A** — zero manifest friction, capability-by-exact-name (no directory/list enumeration), and enforced by existing `session:read` + `isOwnerOnlyArtifact`. |
| **OD-2** | Should clicking **`Owner-only` -> Make shareable** wake the agent immediately via `canvas-action`? | **A.** Yes: queue `req/<id> = { op: "share" }` + send `canvas-action` (wakes 1 turn to run `write_artifact` + `canvas_kv`).<br>**B.** Passive pill + copyable chat prompt only (zero `responseContract`). | **Option A** — gives the owner (and `write` collaborators) a true 1-click "Make shareable" button while keeping chat ("make it shareable") working identically. |
| **OD-3** | Should anonymous public share links (`?canvasShare=<token>`) also read artifacts? | **A.** Keep public links KV-only (`content <= 14 KB`).<br>**B.** Add `/api/canvas-share/artifact` scoped to filenames listed in `cfg/*`. | **Option A** for v1 — keeps unauthenticated bearer links strictly off the session artifact store unless needed later. |

### 9.3 Applicable Quality Gates (`bf-quality-gates`)

- **Gate F1–F7 (`issue-to-pr` v2.4.0):** Full PG16 suite, zero existing test edits without approval, no workarounds, cross-family Opus review, `What this adds`, and email-free commits/PR.
- **Authz & Isolation Tests:** Unit and web tests verify `session:read`, block `base-instructions-*.md` and `canvas*.html`, reject traversal, and ignore forged `sessionId` fields.
- **Portal E2E (`playwright`):** Owner opens private `md-viewer` (`Owner-only` pill) and shares the session. Reader sees guidance first, then renders and live-reloads once `mdv-*.md` publishes.

---

## 10. Source References

| Claim | Repository | File & Line Anchor | Commit |
|---|---|---|---|
| `session:files` restricts `canvas-ws` to `viewerIsOwner` only | `microsoft/PilotSwarm` | `packages/sdk/api/src/session-authz.js:68-88` | `f4e27c69d` |
| `downloadArtifact` uses `session:read` while blocking `base-instructions-*.md` | `microsoft/PilotSwarm` | `packages/sdk/api/src/protocol.js:102`, `packages/app/web/runtime.js:178,415,1938-1942` | `f4e27c69d` |
| `downloadArtifactText` rejects binary artifacts with `ARTIFACT_IS_BINARY` | `microsoft/PilotSwarm` | `packages/sdk/src/session-store.ts:1494-1506` | `f4e27c69d` |
| The filesystem store throws an untyped "Artifact not found" error | `microsoft/PilotSwarm` | `packages/sdk/src/session-store.ts:1484` | `f4e27c69d` |
| `CanvasFrame` bridges `canvas-action`, `canvas-kv`, and `canvas-ws` only | `microsoft/PilotSwarm` | `packages/app/ui/react/src/web-app.js:9724-9951` | `f4e27c69d` |
| `live_state` and `cms_publish_live` are `UNLOGGED` with `pg_notify` | `microsoft/PilotSwarm` | `packages/sdk/src/cms-migrations.ts:14800-14884` | `f4e27c69d` |
| `HttpApiTransport` exposes `api.subscribeLive` per topic | `microsoft/PilotSwarm` | `packages/sdk/api/src/http-api-transport.js:845-871` | `f4e27c69d` |
| `createArtifactTools` jails `fromFile` to the process directory and the temp folder, without session roots | `microsoft/PilotSwarm` | `packages/sdk/src/artifact-tools.ts:72-125`, `packages/sdk/src/managed-session.ts:1037,3805` | `f4e27c69d` |
| Artifact overwrites are atomic whole-file replacements without `ifMatch` CAS | `microsoft/PilotSwarm` | `packages/sdk/src/blob-store.ts:906-930`, `packages/sdk/src/session-store.ts:1360-1361,1448-1479` | `f4e27c69d` |
