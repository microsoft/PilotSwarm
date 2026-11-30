#!/usr/bin/env node
/**
 * Reproducible Portal UX & Live-Data Performance Benchmark Suite.
 *
 * Measures identical end-to-end metrics before and after Phase 3 optimizations:
 *   1. Built dist/ bundle & eager index.html payload (raw, gzip, brotli, preload count)
 *   2. Real Express startServer() HTTP wire bytes (Accept-Encoding: br, gzip) for cold load & 200-session JSON
 *   3. Real PostgreSQL 16 + PortalRuntime DB connection footprint (pg_stat_activity)
 *   4. Real PostgreSQL 16 -> Portal WebSocket live sessionEvent push latency (p50 / p95 / max ms)
 *   5. Real PostgreSQL 16 1,500-session catalog refresh SQL/HTTP time (full drain vs updatedAfter delta)
 *   6. Real Headless Chromium (Playwright) cold deep-link Time-to-Interactive & steady-state 4s poll HTTP count against REAL startServer() + 1,500 PG16 sessions
 *   7. Real Headless Chromium active-turn 3s idle-spinner CPU/style/layout metrics + 600-turn pane resize latency
 *   8. 200-event burst catch-up latency/notifications + 5,000-event WorkflowLog window compute latency
 */
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import zlib from "node:zlib";
import { execFileSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

function parseArgs(argv) {
    const outIdx = argv.indexOf("--out");
    return {
        out: outIdx >= 0 && argv[outIdx + 1] ? path.resolve(argv[outIdx + 1]) : null,
        pgUrl: process.env.BENCH_DATABASE_URL || "",
    };
}

function percentile(sorted, p) {
    if (!sorted.length) return 0;
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
    return Number(sorted[idx].toFixed(2));
}

function median(values) {
    if (!values.length) return 0;
    const s = [...values].sort((a, b) => a - b);
    const mid = Math.floor(s.length / 2);
    return Number((s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2).toFixed(2));
}

function rawHttpGet(port, urlPath, headers = {}) {
    return new Promise((resolve, reject) => {
        const req = http.request(
            { host: "127.0.0.1", port, path: urlPath, method: "GET", headers },
            (res) => {
                const chunks = [];
                res.on("data", (chunk) => chunks.push(chunk));
                res.on("end", () => {
                    const wireBuffer = Buffer.concat(chunks);
                    resolve({
                        statusCode: res.statusCode,
                        headers: res.headers,
                        wireBytes: wireBuffer.length,
                        wireBuffer,
                    });
                });
            },
        );
        req.on("error", reject);
        req.end();
    });
}

async function measureBundleMetrics() {
    const distDir = path.join(ROOT, "packages/app/web/dist");
    const assetsDir = path.join(distDir, "assets");
    const indexHtml = fs.readFileSync(path.join(distDir, "index.html"), "utf8");

    const scriptRefs = [...indexHtml.matchAll(/<script[^>]+src="\/assets\/([^"]+)"/g)].map((m) => m[1]);
    const preloadRefs = [...indexHtml.matchAll(/<link[^>]+rel="modulepreload"[^>]+href="\/assets\/([^"]+)"/g)].map((m) => m[1]);
    const cssRefs = [...indexHtml.matchAll(/<link[^>]+rel="stylesheet"[^>]+href="\/assets\/([^"]+)"/g)].map((m) => m[1]);

    const eagerJsFiles = [...new Set([...scriptRefs, ...preloadRefs])];
    const eagerCssFiles = [...new Set(cssRefs)];

    let eagerJsRawBytes = 0;
    let eagerJsGzipBytes = 0;
    let eagerJsBrotliBytes = 0;
    for (const f of eagerJsFiles) {
        const buf = fs.readFileSync(path.join(assetsDir, f));
        eagerJsRawBytes += buf.length;
        eagerJsGzipBytes += zlib.gzipSync(buf, { level: 6 }).length;
        eagerJsBrotliBytes += zlib.brotliCompressSync(buf, {
            params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 },
        }).length;
    }

    let eagerCssRawBytes = 0;
    let eagerCssGzipBytes = 0;
    let eagerCssBrotliBytes = 0;
    for (const f of eagerCssFiles) {
        const buf = fs.readFileSync(path.join(assetsDir, f));
        eagerCssRawBytes += buf.length;
        eagerCssGzipBytes += zlib.gzipSync(buf, { level: 6 }).length;
        eagerCssBrotliBytes += zlib.brotliCompressSync(buf, {
            params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 },
        }).length;
    }

    let totalDistBytes = Buffer.byteLength(indexHtml);
    for (const entry of fs.readdirSync(assetsDir)) {
        const st = fs.statSync(path.join(assetsDir, entry));
        if (st.isFile()) totalDistBytes += st.size;
    }

    return {
        eagerJsFiles,
        eagerCssFiles,
        modulepreloadCount: preloadRefs.length,
        eagerJsRawBytes,
        eagerCssRawBytes,
        eagerTotalRawBytes: eagerJsRawBytes + eagerCssRawBytes,
        eagerTotalGzipBytes: eagerJsGzipBytes + eagerCssGzipBytes,
        eagerTotalBrotliBytes: eagerJsBrotliBytes + eagerCssBrotliBytes,
        totalDistBytes,
    };
}

async function measureWorkflowLogAndStoreBatch() {
    const uiCore = await import(pathToFileURL(path.join(ROOT, "packages/app/ui/core/src/index.js")).href);
    const wfViewMod = await import(pathToFileURL(path.join(ROOT, "packages/app/ui/core/src/workflow-view.js")).href);

    // 1. 5,000-event WorkflowLog compute latency
    const runId = "run-bench-1";
    const runs = [{ runId, mode: "live", status: "running" }];
    const wfEvents = [];
    for (let i = 0; i < 5000; i++) {
        const stepNum = i % 25;
        wfEvents.push({
            seq: i + 1,
            createdAt: 1785000000000 + i * 250,
            eventType: i % 2 === 0 ? "workflow.state_started" : "workflow.state_completed",
            data: {
                runId,
                stateId: `step_${stepNum}`,
                stateType: "script",
                nodeExecutionId: `exec_${i}`,
                outcome: "succeeded",
                durationMs: 42,
            },
        });
    }

    const computeLogOnce = () => {
        if (typeof wfViewMod.workflowLogWindowedActivity === "function") {
            return wfViewMod.workflowLogWindowedActivity(wfEvents, { runId, runs, current: null });
        }
        const filtered = wfViewMod.workflowLogEvents(wfEvents, { runId, runs });
        const all = wfViewMod.workflowActivity(filtered, { runId: null, limit: Infinity });
        return wfViewMod.workflowLogWindow(all, null);
    };
    for (let i = 0; i < 3; i++) computeLogOnce();
    const logSamples = [];
    let logRowsCount = 0;
    for (let i = 0; i < 25; i++) {
        const t0 = performance.now();
        const res = computeLogOnce();
        logSamples.push(performance.now() - t0);
        logRowsCount = res.rows.length;
    }

    // 2. 200-event burst catch-up store notifications & duration
    const stubTransport = {
        mode: "remote",
        start: async () => {},
        stop: async () => {},
        listSessions: async () => [],
        listSessionsPage: async () => ({ sessions: [], hasMore: false }),
        listSessionGroups: async () => [],
        listModels: async () => [],
        getSession: async (id) => ({
            sessionId: id,
            title: "Burst Session",
            status: "running",
            createdAt: 1785000000000,
            updatedAt: 1785000001000,
        }),
        getSessionEvents: async (_id, afterSeq) => {
            if (!afterSeq || afterSeq === 0) {
                return [{ seq: 1, createdAt: 1785000000000, eventType: "user.message", data: { content: "Seed" } }];
            }
            if (afterSeq > 1) return [];
            return Array.from({ length: 200 }, (_, idx) => ({
                seq: idx + 2,
                createdAt: 1785000000010 + idx * 10,
                eventType: idx % 3 === 0
                    ? "user.message"
                    : idx % 3 === 1
                        ? "tool.execution_start"
                        : "assistant.message",
                data: idx % 3 === 0
                    ? { content: `Question ${idx}` }
                    : idx % 3 === 1
                        ? { toolName: "bash", toolCallId: `tc_${idx}`, arguments: { command: "echo hi" } }
                        : { content: `Answer ${idx} with \`inline\` and code:\n\`\`\`js\nconst x = ${idx};\n\`\`\`` },
            }));
        },
        subscribeSession: () => () => {},
    };

    const store = uiCore.createStore(uiCore.appReducer, uiCore.createInitialState());
    const controller = new uiCore.PilotSwarmUiController({ store, transport: stubTransport });
    const sessionId = "00000000-0000-4000-8000-000000000099";
    controller.dispatch({
        type: "sessions/loaded",
        sessions: [{
            sessionId,
            title: "Burst Session",
            status: "running",
            createdAt: 1785000000000,
            updatedAt: 1785000001000,
        }],
    });
    controller.dispatch({ type: "sessions/selected", sessionId });
    await controller.ensureSessionHistory(sessionId, { force: true });

    let storeNotifications = 0;
    const unsub = store.subscribe(() => {
        storeNotifications += 1;
    });
    const tBurst0 = performance.now();
    await controller.syncSessionEvents(sessionId);
    const burst200EventsMs = Number((performance.now() - tBurst0).toFixed(2));
    unsub();

    // 3. Width-change projection cost across loaded 200-event session
    const state = controller.getState();
    const projectAtWidth = (w) => {
        if (typeof uiCore.selectTranscriptBlocks === "function") {
            return uiCore.selectTranscriptBlocks(state, { contentWidth: w });
        }
        return uiCore.selectChatLines(state, w, { tableMode: "sentinel" });
    };
    projectAtWidth(120);
    const widthSamples = [];
    for (let i = 0; i < 20; i++) {
        const w = 80 + (i % 10) * 6;
        const t0 = performance.now();
        projectAtWidth(w);
        widthSamples.push(performance.now() - t0);
    }

    return {
        workflowLog5000EventsMedianMs: median(logSamples),
        workflowLogRows: logRowsCount,
        burst200EventsMs,
        burst200StoreNotifications: storeNotifications,
        transcriptWidthChangeProjectionMedianMs: median(widthSamples),
    };
}

async function measureRealPortalAndPlaywrightMetrics(pgUrl, bundleInfo) {
    const pgMod = await import("pg");
    const PgPool = pgMod.default?.Pool || pgMod.Pool;
    const wsMod = await import("ws");
    const WebSocket = wsMod.default || wsMod.WebSocket;
    const pwMod = await import("@playwright/test");
    const chromium = pwMod.chromium || pwMod.default?.chromium;
    const stubMod = await import(
        pathToFileURL(path.join(ROOT, "packages/app/web/test/e2e/stub-server.mjs")).href
    );
    const serverMod = await import(pathToFileURL(path.join(ROOT, "packages/app/web/server.js")).href);
    const cmsMod = await import(pathToFileURL(path.join(ROOT, "packages/sdk/dist/cms.js")).href);

    process.env.DATABASE_URL = pgUrl;
    process.env.PORTAL_MODE = "remote";
    process.env.PORTAL_AUTH_PROVIDER = "none";
    process.env.AUTHZ_ENFORCE_OWNERSHIP = "false";

    const server = await serverMod.startServer({ port: 0, host: "127.0.0.1" });
    const port = server.address().port;

    const adminPool = new PgPool({ connectionString: pgUrl, max: 2 });
    const writerCatalog = await cmsMod.PgSessionCatalog.create(pgUrl);
    try {
        // Trigger lazy runtime.start() and warm pools before counting PG connections
        await rawHttpGet(port, "/api/v1/bootstrap", { "Accept-Encoding": "br, gzip" });
        await rawHttpGet(port, "/api/v1/management/sessions?limit=50", { "Accept-Encoding": "br, gzip" });
        await new Promise((r) => setTimeout(r, 400));

        // Subtract adminPool (1) + writerCatalog (1) to report pure Portal server DB connections
        const connRes = await adminPool.query(`
            SELECT count(*)::int AS cnt
            FROM pg_stat_activity
            WHERE datname = current_database()
              AND pid <> pg_backend_pid()
        `);
        const totalOtherConns = connRes.rows[0]?.cnt ?? 0;
        const writerConns = writerCatalog.pool?.totalCount ?? 1;
        const portalDbConnections = Math.max(1, totalOtherConns - writerConns);

        // Seed 1,500 sessions + 1 older deep-link target session (page 7 of catalog!)
        const cmsSchema = writerCatalog.schema || "copilot_sessions";
        const nowMs = Date.now();
        await adminPool.query(`
            INSERT INTO "${cmsSchema}".sessions (
                session_id, state, title, agent_id, is_system, created_at, updated_at
            )
            SELECT
                '00000000-0000-4000-8000-' || lpad(gs::text, 12, '0'),
                CASE WHEN gs % 5 = 0 THEN 'running' ELSE 'idle' END,
                'Benchmark Session #' || gs || ' — realistic title payload for catalog pagination and wire transfer test',
                'blackfinger-v2',
                (gs % 20 = 0),
                to_timestamp((${nowMs} - (1500 - gs) * 60000.0) / 1000.0),
                to_timestamp((${nowMs} - (1500 - gs) * 1000.0) / 1000.0)
            FROM generate_series(1, 1500) AS gs
            ON CONFLICT (session_id) DO NOTHING
        `);

        const deepLinkSessionId = "00000000-0000-4000-8000-000000000120";
        const seedEvents = [];
        for (let i = 1; i <= 20; i++) {
            seedEvents.push({ eventType: "user.message", data: { content: `Deep-link user prompt ${i}` } });
            seedEvents.push({ eventType: "assistant.message", data: { content: `Deep-link assistant answer ${i}` } });
        }
        await writerCatalog.recordEvents(deepLinkSessionId, seedEvents, "bench-seed");

        // Measure real HTTP wire bytes with Accept-Encoding: br, gzip
        const indexRes = await rawHttpGet(port, "/", { "Accept-Encoding": "br, gzip" });
        let wireEagerAssetsBytes = indexRes.wireBytes;
        const assetEncodings = new Set();
        if (indexRes.headers["content-encoding"]) assetEncodings.add(indexRes.headers["content-encoding"]);
        for (const f of [...bundleInfo.eagerJsFiles, ...bundleInfo.eagerCssFiles]) {
            const r = await rawHttpGet(port, `/assets/${f}`, { "Accept-Encoding": "br, gzip" });
            wireEagerAssetsBytes += r.wireBytes;
            if (r.headers["content-encoding"]) assetEncodings.add(r.headers["content-encoding"]);
        }

        const apiPageRes = await rawHttpGet(port, "/api/v1/management/sessions?limit=200", {
            "Accept-Encoding": "br, gzip",
        });

        // Measure 1,500-session full catalog HTTP drain vs incremental delta poll
        const fullDrainSamples = [];
        for (let iter = 0; iter < 6; iter++) {
            const t0 = performance.now();
            for (const sysFilter of ["only", "exclude"]) {
                let cursor = null;
                for (let p = 0; p < 20; p++) {
                    const q = new URLSearchParams({ limit: "200", systemFilter: sysFilter });
                    if (cursor) q.set("cursor", JSON.stringify(cursor));
                    const r = await fetch(`http://127.0.0.1:${port}/api/v1/management/sessions?${q}`);
                    const body = await r.json();
                    const res = body.result || body;
                    if (!res.hasMore || !res.nextCursor) break;
                    cursor = res.nextCursor;
                }
            }
            fullDrainSamples.push(performance.now() - t0);
        }

        const deltaWatermark = nowMs - 1500;
        const deltaSamples = [];
        for (let iter = 0; iter < 6; iter++) {
            const t0 = performance.now();
            for (const sysFilter of ["only", "exclude"]) {
                const q = new URLSearchParams({
                    limit: "200",
                    systemFilter: sysFilter,
                    includeDeleted: "true",
                    updatedAfter: String(deltaWatermark),
                });
                const r = await fetch(`http://127.0.0.1:${port}/api/v1/management/sessions?${q}`);
                await r.json();
            }
            deltaSamples.push(performance.now() - t0);
        }

        // Measure live recordEvents -> WebSocket sessionEvent push latency
        const liveSessionId = "00000000-0000-4000-8000-000000001500";
        const ws = new WebSocket(`ws://127.0.0.1:${port}/api/v1/ws`);
        await new Promise((resolve, reject) => {
            ws.once("open", resolve);
            ws.once("error", reject);
        });

        const pendingTimestamps = new Map();
        const pushLatenciesMs = [];
        let readyResolve;
        const readyPromise = new Promise((r) => { readyResolve = r; });

        ws.on("message", (raw) => {
            const msg = JSON.parse(String(raw));
            if ((msg.type === "ok" || msg.type === "subscribed") && msg.id === "sub-1") {
                readyResolve();
            } else if (msg.type === "sessionEvent" && msg.sessionId === liveSessionId) {
                const tag = msg.event?.data?.benchTag;
                if (tag && pendingTimestamps.has(tag)) {
                    const sentAt = pendingTimestamps.get(tag);
                    pendingTimestamps.delete(tag);
                    pushLatenciesMs.push(performance.now() - sentAt);
                }
            }
        });

        ws.send(JSON.stringify({ id: "sub-1", type: "subscribeSession", sessionId: liveSessionId }));
        await Promise.race([readyPromise, new Promise((r) => setTimeout(r, 500))]);
        await new Promise((r) => setTimeout(r, 300));

        for (let i = 0; i < 24; i++) {
            const delayMs = 35 + ((i * 67) % 180);
            await new Promise((r) => setTimeout(r, delayMs));
            const tag = `push-${i}-${Date.now()}`;
            pendingTimestamps.set(tag, performance.now());
            await writerCatalog.recordEvents(
                liveSessionId,
                [{ eventType: "assistant.message", data: { content: `Live benchmark ${i}`, benchTag: tag } }],
                "bench-worker",
            );
            const waitStart = performance.now();
            while (pendingTimestamps.has(tag) && performance.now() - waitStart < 1500) {
                await new Promise((r) => setTimeout(r, 2));
            }
        }
        ws.close();
        const sortedPush = [...pushLatenciesMs].sort((a, b) => a - b);

        // Real Playwright Browser Metrics against REAL startServer() + 1,500 PG16 sessions
        const browser = await chromium.launch({ headless: true });
        let browserMetrics;
        try {
            const context1 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
            const page1 = await context1.newPage();
            let bootApiRequests = 0;
            let steadyPollApiRequests = 0;
            let phase = "boot";
            await page1.route("**/api/**", async (route) => {
                if (phase === "boot") bootApiRequests += 1;
                else if (phase === "steady") steadyPollApiRequests += 1;
                // Simulate 8ms regional network RTT so sequential waterfalls show true wall-clock cost
                await new Promise((r) => setTimeout(r, 8));
                await route.continue();
            });

            const tCold0 = performance.now();
            await page1.goto(`http://127.0.0.1:${port}/?session=${deepLinkSessionId}`, {
                waitUntil: "domcontentloaded",
            });
            await page1.waitForSelector(".ps-chat-panel .ps-line", { timeout: 30_000 });
            const coldDeepLinkInteractiveMs = Number((performance.now() - tCold0).toFixed(2));
            const bootRequestsAtInteractive = bootApiRequests;

            // Let background catalog pages settle, then measure one 4.6s steady-state poll window
            await page1.waitForTimeout(2000);
            phase = "steady";
            steadyPollApiRequests = 0;
            await page1.waitForTimeout(4600);
            const steadyWindowRequests = steadyPollApiRequests;
            phase = "done";
            await context1.close();

            // Active-Turn Idle Spinner Overhead (3s window) & 600-Turn Splitter Resize
            const stub600 = await stubMod.startStubServer(0, {
                sessionCount: 12,
                transcriptTurns: 600,
            });
            try {
                const context2 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
                const page2 = await context2.newPage();
                await page2.goto(
                    `http://127.0.0.1:${stub600.port}/?session=11111110-2222-3333-4444-555555555550`,
                    { waitUntil: "networkidle" },
                );
                await page2.waitForSelector(".ps-chat-panel .ps-line", { timeout: 25_000 });
                await page2.waitForTimeout(1500);

                const cdp = await context2.newCDPSession(page2);
                await cdp.send("Performance.enable");
                const readPerfMap = async () => {
                    const { metrics } = await cdp.send("Performance.getMetrics");
                    return Object.fromEntries(metrics.map((m) => [m.name, m.value]));
                };

                // Also count DOM mutations inside .ps-chat-panel vs .ps-panel-bottom-sticky over 3,000ms
                await page2.evaluate(() => {
                    window.__benchChatMutations = 0;
                    window.__benchStickyMutations = 0;
                    const panel = document.querySelector(".ps-chat-panel");
                    const obs = new MutationObserver((records) => {
                        for (const r of records) {
                            if (r.target?.closest?.(".ps-panel-bottom-sticky")) window.__benchStickyMutations += 1;
                            else window.__benchChatMutations += 1;
                        }
                    });
                    if (panel) obs.observe(panel, { subtree: true, childList: true, characterData: true, attributes: true });
                    window.__benchObs = obs;
                });

                const beforeIdle = await readPerfMap();
                await page2.waitForTimeout(3000);
                const afterIdle = await readPerfMap();
                const mutCounts = await page2.evaluate(() => {
                    window.__benchObs?.disconnect();
                    return {
                        chatOutsideSticky: window.__benchChatMutations || 0,
                        stickyOnly: window.__benchStickyMutations || 0,
                    };
                });

                const activeTurnIdle3sScriptMs = Number(
                    (((afterIdle.ScriptDuration || 0) - (beforeIdle.ScriptDuration || 0)) * 1000).toFixed(2),
                );
                const activeTurnIdle3sTaskMs = Number(
                    (((afterIdle.TaskDuration || 0) - (beforeIdle.TaskDuration || 0)) * 1000).toFixed(2),
                );
                const activeTurnIdle3sRecalcStyleCount =
                    (afterIdle.RecalcStyleCount || 0) - (beforeIdle.RecalcStyleCount || 0);
                const activeTurnIdle3sLayoutCount =
                    (afterIdle.LayoutCount || 0) - (beforeIdle.LayoutCount || 0);

                const resizeSamples = [];
                for (let i = 0; i < 10; i++) {
                    const w = 1440 - (i % 5) * 60;
                    const t0 = performance.now();
                    await page2.setViewportSize({ width: w, height: 900 });
                    await page2.evaluate(() => new Promise((r) => requestAnimationFrame(() => r())));
                    resizeSamples.push(performance.now() - t0);
                }
                await page2.setViewportSize({ width: 1440, height: 900 });
                await page2.waitForTimeout(1000);
                const bottomGapPx = await page2.evaluate(() => {
                    const scroller = document.querySelector(".ps-chat-panel .ps-scroll-panel");
                    if (!scroller) return -1;
                    return Math.round(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop);
                });

                await context2.close();
                browserMetrics = {
                    coldDeepLinkInteractiveMs,
                    bootApiRequestsBeforeInteractive: bootRequestsAtInteractive,
                    steadyPollApiRequestsIn4_6s: steadyWindowRequests,
                    activeTurnIdle3sScriptMs,
                    activeTurnIdle3sTaskMs,
                    activeTurnIdle3sRecalcStyleCount,
                    activeTurnIdle3sLayoutCount,
                    activeTurnIdle3sNonStickyMutations: mutCounts.chatOutsideSticky,
                    activeTurnIdle3sStickyMutations: mutCounts.stickyOnly,
                    resize600TurnsMedianMs: median(resizeSamples),
                    bottomScrollLandingGapPx: bottomGapPx,
                };
            } finally {
                await new Promise((r) => stub600.server.close(r)).catch(() => {});
            }
        } finally {
            await browser.close().catch(() => {});
        }

        return {
            backend: {
                portalDbConnections,
                wireEagerAssetsBytes,
                wireAssetContentEncodings: [...assetEncodings],
                wireSessionsPage200Bytes: apiPageRes.wireBytes,
                wireSessionsPageContentEncoding: apiPageRes.headers["content-encoding"] || "identity",
                catalog1500FullDrainMedianMs: median(fullDrainSamples),
                catalog1500DeltaPollMedianMs: median(deltaSamples),
                liveEventPushSamples: sortedPush.length,
                liveEventPushP50Ms: percentile(sortedPush, 50),
                liveEventPushP95Ms: percentile(sortedPush, 95),
                liveEventPushMaxMs: percentile(sortedPush, 100),
            },
            browser: browserMetrics,
        };
    } finally {
        await writerCatalog.close().catch(() => {});
        await adminPool.end().catch(() => {});
        await server.stopPortal().catch(() => {});
    }
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    if (!args.pgUrl) {
        throw new Error("BENCH_DATABASE_URL is required to run full backend + live-push benchmarks.");
    }
    const gitSha = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim();
    console.error(`[bench] Starting benchmark on HEAD=${gitSha}...`);

    const bundle = await measureBundleMetrics();
    console.error(`[bench] Bundle measured: eagerRaw=${bundle.eagerTotalRawBytes}B`);

    const unit = await measureWorkflowLogAndStoreBatch();
    console.error(`[bench] Unit/store measured: wfLog=${unit.workflowLog5000EventsMedianMs}ms, burstNotifs=${unit.burst200StoreNotifications}`);

    const { backend, browser } = await measureRealPortalAndPlaywrightMetrics(args.pgUrl, bundle);
    console.error(`[bench] Backend measured: pushP50=${backend.liveEventPushP50Ms}ms, wireEager=${backend.wireEagerAssetsBytes}B, conns=${backend.portalDbConnections}`);
    console.error(`[bench] Browser measured: coldDeepLink=${browser.coldDeepLinkInteractiveMs}ms, steadyReqs=${browser.steadyPollApiRequestsIn4_6s}, idle3sScript=${browser.activeTurnIdle3sScriptMs}ms`);

    const report = {
        gitSha,
        measuredAt: new Date().toISOString(),
        nodeVersion: process.version,
        bundle,
        unit,
        backend,
        browser,
    };

    const json = JSON.stringify(report, null, 2);
    if (args.out) {
        fs.mkdirSync(path.dirname(args.out), { recursive: true });
        fs.writeFileSync(args.out, json + "\n", "utf8");
    }
    process.stdout.write(json + "\n");
}

main().catch((err) => {
    console.error("[bench] FAILED:", err);
    process.exit(1);
});
