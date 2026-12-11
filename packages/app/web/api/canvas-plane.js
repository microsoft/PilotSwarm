import pg from "pg";
import { CANVAS_COMMENT_KEY_PREFIX } from "pilotswarm-sdk/api";
import { pgErrorCode } from "./pg-error-code.js";

/**
 * The canvas-plane relay: one LISTEN connection to the CMS primary, fanned
 * out to WebSocket subscribers by session id.
 *
 * Deliberately a PURE fan-out. The NOTIFY payload already carries everything
 * a viewer needs ({slot, seq, kind} and, for small patches, the patch
 * itself); when it does not (big patch, PUT, doc), the ping is a pointer and
 * the BROWSER fetches the snapshot through the authorized REST path
 * (getCanvasLive). No queries here, no state worth losing, so any number of
 * relay processes scale with zero coordination — NOTIFY broadcasts to all.
 *
 * Connection discipline (the dispatcher-freeze lesson): TCP keepalive on the
 * client, a 30 s liveness probe, and reconnect-with-backoff. Subscriptions
 * live in process memory, so a reconnect needs no re-reads — browsers detect
 * any missed seq and resync themselves.
 *
 * `connection` is the pg client config for the session catalog database,
 * from buildSessionCatalogPgClientConfig in pilotswarm-sdk. It follows the
 * CMS rules: the same database, the sslmode fix, and the managed-identity
 * password callback. `null` means no database, so the plane is unavailable.
 * Without `connection`, a plain `connectionString` is used as before.
 *
 * Canvas comment keys (`cm/`) have their own channel, `commentChannel`
 * (migration 0106). An older server LISTENs on `channel` only, so it never
 * learns a comment key. This relay takes `cm/` keys only from
 * `commentChannel`, as pointers without a value; the socket layer forwards
 * them only to signed-in clients that declared canvas comments.
 */
export function createCanvasPlane({
    connection,
    connectionString = process.env.DATABASE_URL,
    schema = process.env.PILOTSWARM_CMS_SCHEMA || "copilot_sessions",
    channel = "pilotswarm_canvas_live",
    commentChannel = "pilotswarm_canvas_comments",
    createClient = (options) => new pg.Client(options),
} = {}) {
    const subscribers = new Map(); // sessionId -> Set<cb>
    let client = null;
    let stopped = false;
    let probeTimer = null;
    let reconnectTimer = null;
    let reconnectDelay = 1_000;
    // The connection whose liveness probe has not answered yet, and how each connection is dropped (its onGone).
    let probing = null;
    const drops = new WeakMap();

    const clientConfig = connection !== undefined
        ? connection
        : (connectionString ? { connectionString } : null);
    const available = Boolean(clientConfig);

    async function connect() {
        if (stopped || !available) return;
        const next = createClient({ ...clientConfig, keepAlive: true });
        try {
            await next.connect();
            await next.query(`LISTEN ${channel}`);
            await next.query(`LISTEN ${commentChannel}`);
        } catch (error) {
            // One line with the error code only. The backoff caps it at
            // one line per 15 s.
            console.warn(`[canvas-plane] LISTEN connect failed (${pgErrorCode(error)}); retrying`);
            try { await next.end(); } catch { /* already dead */ }
            scheduleReconnect();
            return;
        }
        client = next;
        reconnectDelay = 1_000;
        next.on("notification", (msg) => {
            let payload;
            try {
                payload = JSON.parse(msg.payload || "");
            } catch {
                return;
            }
            // Multi-schema deployments (and test suites) share the channel;
            // the payload names its schema so we never cross streams.
            if (payload?.schema && payload.schema !== schema) return;
            const handlers = subscribers.get(payload?.sessionId);
            if (!handlers) return;
            // A comment key counts only from the comment channel, and only a comment key comes from it.
            const commentPing = msg.channel === commentChannel;
            const commentKey = payload.kind === "kv" && String(payload.key ?? "").startsWith(CANVAS_COMMENT_KEY_PREFIX);
            if (commentPing !== commentKey) return;
            // The KV branch is a separate dispatch path from doc/data: one
            // `rev` per KEY (max-wins), never the slot's seq chain. Feeding
            // per-key revs into seq would read as a gap and resync-storm.
            const update = payload.kind === "kv"
                ? {
                    slot: Number(payload.slot),
                    kind: "kv",
                    key: String(payload.key ?? ""),
                    rev: Number(payload.rev),
                    op: payload.op === "delete" ? "delete" : "put",
                    ...(payload.value !== undefined && !commentKey ? { value: payload.value } : {}),
                }
                : {
                    slot: Number(payload.slot),
                    seq: Number(payload.seq),
                    kind: payload.kind === "doc" ? "doc" : "data",
                    ...(payload.patch && typeof payload.patch === "object" ? { patch: payload.patch } : {}),
                };
            for (const cb of handlers) {
                try { cb(update); } catch { /* one bad socket must not stop the fan-out */ }
            }
        });
        // pg fires both "error" and "end" when a connection drops: act once,
        // close the old client, and open one new one (two LISTEN clients
        // would send every canvas update twice).
        let gone = false;
        const onGone = () => {
            if (gone) return;
            gone = true;
            if (client === next) client = null;
            next.end().catch(() => { /* already dead */ });
            scheduleReconnect();
        };
        drops.set(next, onGone);
        next.on("error", onGone);
        next.on("end", onGone);
    }

    function scheduleReconnect() {
        if (stopped || reconnectTimer) return;
        const delay = reconnectDelay;
        reconnectDelay = Math.min(reconnectDelay * 2, 15_000);
        reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            void connect();
        }, delay);
        reconnectTimer.unref?.();
    }

    return {
        available,
        async start() {
            if (!available) return;
            await connect();
            // Liveness probe: a LISTEN connection can die silently behind
            // NAT/pools. A failed probe triggers the error path → reconnect.
            // A probe still out at the next tick means the connection stopped answering: it is dropped and a new one
            // opened, never given a second query while one is still out (pg warns "Calling client.query() when the
            // client is already executing a query", and the probe would only queue behind the first).
            probeTimer = setInterval(() => {
                const current = client;
                if (!current) return;
                if (probing === current) {
                    probing = null;
                    drops.get(current)?.();
                    return;
                }
                probing = current;
                const answered = () => { if (probing === current) probing = null; };
                current.query("SELECT 1").then(answered, answered); // a failure: the error handler reconnects
            }, 30_000);
            if (probeTimer.unref) probeTimer.unref();
        },
        subscribe(sessionId, cb) {
            const key = String(sessionId || "").trim();
            if (!key) return () => {};
            if (!subscribers.has(key)) subscribers.set(key, new Set());
            subscribers.get(key).add(cb);
            return () => {
                const handlers = subscribers.get(key);
                if (!handlers) return;
                handlers.delete(cb);
                if (handlers.size === 0) subscribers.delete(key);
            };
        },
        async stop() {
            stopped = true;
            if (probeTimer) clearInterval(probeTimer);
            if (reconnectTimer) clearTimeout(reconnectTimer);
            subscribers.clear();
            if (client) {
                try { await client.end(); } catch { /* going down anyway */ }
                client = null;
            }
        },
    };
}
