// Prompts that were sent and wait for their turn, kept for a reload of this
// browser tab. The server stores a prompt when its turn starts; until then only
// the page that sent it can show it, and a phone may drop that page.
//
// sessionStorage, not localStorage: another tab must not show or resend these,
// and the text goes away with the tab. One key per prompt and per user.
const KEY_PREFIX = "pilotswarm.sent-prompt:";
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

const keyOf = (...parts) => KEY_PREFIX + parts.map((part) => encodeURIComponent(part)).join(":");

export function createSentPromptStore({ storage = () => window.sessionStorage, now = Date.now } = {}) {
    // Blocked or full storage costs only the reload case.
    const attempt = (use, fallback) => {
        try { return use(storage()); } catch { return fallback; }
    };
    return {
        listSessions(owner) {
            return attempt((store) => {
                const prefix = `${keyOf(owner)}:`;
                return [...new Set(Array.from({ length: store.length }, (_, i) => store.key(i))
                    .filter((k) => k?.startsWith(prefix))
                    .map((k) => k.slice(prefix.length).split(":")[0])
                    .filter(Boolean).map(decodeURIComponent))];
            }, []);
        },
        /** The kept prompts of one session, oldest first. */
        list(owner, sessionId) {
            return attempt((store) => {
                const prefix = `${keyOf(owner, sessionId)}:`;
                const keys = Array.from({ length: store.length }, (_, index) => store.key(index))
                    .filter((key) => key?.startsWith(prefix));
                const items = [];
                for (const key of keys) {
                    let item = null;
                    try { item = JSON.parse(store.getItem(key)); } catch { /* dropped below */ }
                    if (item?.id && Array.isArray(item.clientMessageIds) && now() - item.createdAt < MAX_AGE_MS) items.push(item);
                    else store.removeItem(key);
                }
                return items.sort((a, b) => a.createdAt - b.createdAt);
            }, []);
        },
        put(owner, sessionId, { id, text, createdAt, phase, attempted, clientMessageIds, attachments }) {
            attempt((store) => store.setItem(
                keyOf(owner, sessionId, id),
                JSON.stringify({ id, text, createdAt, phase, attempted, clientMessageIds, attachments }),
            ));
        },
        remove(owner, sessionId, id) {
            attempt((store) => store.removeItem(keyOf(owner, sessionId, id)));
        },
    };
}
