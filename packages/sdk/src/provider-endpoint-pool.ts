/**
 * Session-sticky multi-endpoint pool for model providers.
 *
 * A single logical provider (for example `azure-openai`) may declare multiple
 * backend endpoints across regions or accounts to multiply per-region TPM/RPM
 * capacity without splitting budgets or changing `provider:model` names.
 *
 * Placement invariants:
 * - **Sticky while warm:** once a session is pinned to an endpoint, every turn
 *   on that warm session reuses the same endpoint (preserving prompt caches,
 *   avoiding runtime recycling, and keeping stateful API chains intact).
 * - **Balanced on start and rehydrate:** when a session has no pin (new
 *   session start, or after dehydrate / evict / destroy calls `releaseSession`),
 *   selection prefers healthy (non-throttled) endpoints with the fewest active
 *   pinned sessions, breaking ties round-robin.
 * - **Rate-limit circuit break:** `recordRateLimit` places the throttled
 *   endpoint into a bounded cooldown and releases the affected session's pin so
 *   its retry / next rehydrate lands on a healthy endpoint when one exists.
 */

export interface EndpointCandidate {
    baseUrl: string;
}

export interface SessionEndpointPin {
    providerId: string;
    endpointIndex: number;
    baseUrl: string;
}

export const DEFAULT_ENDPOINT_RATE_LIMIT_COOLDOWN_MS = 65_000;
export const RATE_LIMIT_MAX_HINT_SECONDS = 300;

/**
 * Detect upstream LLM provider 429 / token-rate-limit throttling errors.
 *
 * Excludes internal PilotSwarm tool/messaging rate limits (such as
 * `session message rate_limited` or `INBOX_RATE_LIMITED`) so only genuine
 * model-provider throttling enters the durable rate-limit wait / cooldown path.
 */
export function isRateLimitError(message?: string): boolean {
    const text = String(message || "");
    if (!text) return false;
    if (/\bsession (?:message|reply) rate_limited\b/i.test(text)) return false;
    if (/\bINBOX_RATE_LIMITED\b/.test(text)) return false;
    return (
        /\b429\b/.test(text)
        || /\btoo_many_requests\b/i.test(text)
        || /\btoo many requests\b/i.test(text)
        || /\brate_limit_exceeded\b/i.test(text)
        || /\bexceeded token rate limit\b/i.test(text)
        || /\btoken rate limit\b/i.test(text)
        || /\brate limit exceeded\b/i.test(text)
        || /\brequests? per minute\b/i.test(text)
        || /\btokens? per minute\b/i.test(text)
    );
}

/**
 * Extract a reset/retry-after hint in seconds from a rate-limit error message
 * when available (`retry-after-ms`, `x-ratelimit-reset-tokens`, `retry after N s`).
 * Bounded to [1, RATE_LIMIT_MAX_HINT_SECONDS].
 */
export function parseRateLimitRetryAfterSeconds(message?: string): number | null {
    const text = String(message || "");
    if (!text) return null;

    const resetTokens = /x-ratelimit-reset-tokens["'\s:=]+(\d+(?:\.\d+)?)/i.exec(text);
    const retryAfterMs = /retry-after-ms["'\s:=]+(\d+(?:\.\d+)?)/i.exec(text);
    const retryAfterSec = /retry[- ]after(?:-seconds)?["'\s:=]+(\d+(?:\.\d+)?)\s*(?:s|sec|seconds)?\b/i.exec(text);

    let bestSeconds = 0;
    if (resetTokens) {
        const val = Math.ceil(Number(resetTokens[1]));
        if (Number.isFinite(val) && val > bestSeconds) bestSeconds = val;
    }
    if (retryAfterMs) {
        const val = Math.ceil(Number(retryAfterMs[1]) / 1000);
        if (Number.isFinite(val) && val > bestSeconds) bestSeconds = val;
    }
    if (retryAfterSec) {
        const val = Math.ceil(Number(retryAfterSec[1]));
        if (Number.isFinite(val) && val > bestSeconds) bestSeconds = val;
    }
    if (bestSeconds <= 0) return null;
    return Math.min(RATE_LIMIT_MAX_HINT_SECONDS, Math.max(1, bestSeconds));
}

export class ProviderEndpointPool {
    private readonly sessionPins = new Map<string, SessionEndpointPin>();
    private readonly cooldowns = new Map<string, number>();
    private readonly rrCursor = new Map<string, number>();

    private static cooldownKey(providerId: string, baseUrl: string): string {
        return `${providerId}\0${baseUrl}`;
    }

    /**
     * Select an endpoint candidate for `sessionId` under `providerId`.
     *
     * Reuses the session's existing pin while it stays warm and valid; assigns
     * a new pin on session start, after dehydrate/evict (`releaseSession`),
     * after provider/model change, or after `recordRateLimit` unpins it.
     */
    selectForSession<T extends EndpointCandidate>(
        sessionId: string,
        providerId: string,
        candidates: readonly T[],
        nowMs: number = Date.now(),
    ): { candidate: T; endpointIndex: number; reusedPin: boolean } {
        if (candidates.length === 0) {
            throw new Error(`Provider "${providerId}" has no configured endpoints.`);
        }

        const existing = this.sessionPins.get(sessionId);
        if (existing && existing.providerId === providerId) {
            const idx = candidates.findIndex((c) => c.baseUrl === existing.baseUrl);
            if (idx >= 0) {
                if (idx !== existing.endpointIndex) {
                    this.sessionPins.set(sessionId, { providerId, endpointIndex: idx, baseUrl: existing.baseUrl });
                }
                return { candidate: candidates[idx], endpointIndex: idx, reusedPin: true };
            }
        }

        if (candidates.length === 1) {
            this.sessionPins.set(sessionId, { providerId, endpointIndex: 0, baseUrl: candidates[0].baseUrl });
            return { candidate: candidates[0], endpointIndex: 0, reusedPin: false };
        }

        // Count live pinned sessions per endpoint for this provider.
        const activeCounts = new Array<number>(candidates.length).fill(0);
        for (const [sid, pin] of this.sessionPins.entries()) {
            if (sid === sessionId || pin.providerId !== providerId) continue;
            const idx = candidates.findIndex((c) => c.baseUrl === pin.baseUrl);
            if (idx >= 0) activeCounts[idx] += 1;
        }

        // Prefer endpoints not currently in rate-limit cooldown.
        const healthyIndices: number[] = [];
        for (let i = 0; i < candidates.length; i++) {
            const until = this.cooldowns.get(ProviderEndpointPool.cooldownKey(providerId, candidates[i].baseUrl)) ?? 0;
            if (until <= nowMs) {
                healthyIndices.push(i);
            }
        }

        let eligible: number[];
        if (healthyIndices.length > 0) {
            eligible = healthyIndices;
        } else {
            // Every endpoint is in cooldown: pick among those whose cooldown expires earliest.
            let earliest = Infinity;
            for (let i = 0; i < candidates.length; i++) {
                const until = this.cooldowns.get(ProviderEndpointPool.cooldownKey(providerId, candidates[i].baseUrl)) ?? 0;
                if (until < earliest) earliest = until;
            }
            eligible = [];
            for (let i = 0; i < candidates.length; i++) {
                const until = this.cooldowns.get(ProviderEndpointPool.cooldownKey(providerId, candidates[i].baseUrl)) ?? 0;
                if (until === earliest) eligible.push(i);
            }
        }

        // Among eligible endpoints, choose lowest active session count, breaking ties round-robin.
        let minActive = Infinity;
        for (const idx of eligible) {
            if (activeCounts[idx] < minActive) minActive = activeCounts[idx];
        }
        const tied = eligible.filter((idx) => activeCounts[idx] === minActive);

        const cursor = this.rrCursor.get(providerId) ?? 0;
        let chosen = tied[0];
        let bestDist = Infinity;
        for (const idx of tied) {
            const dist = (idx - (cursor % candidates.length) + candidates.length) % candidates.length;
            if (dist < bestDist) {
                bestDist = dist;
                chosen = idx;
            }
        }

        this.rrCursor.set(providerId, (chosen + 1) % candidates.length);
        this.sessionPins.set(sessionId, {
            providerId,
            endpointIndex: chosen,
            baseUrl: candidates[chosen].baseUrl,
        });
        return { candidate: candidates[chosen], endpointIndex: chosen, reusedPin: false };
    }

    /** Release a session's pin (called on dehydrate, evict, destroy, or session recycle). */
    releaseSession(sessionId: string): void {
        this.sessionPins.delete(sessionId);
    }

    /**
     * Mark the session's current endpoint as rate-limited and unpin the session
     * so its next attempt or rehydrate can move to a healthy endpoint.
     *
     * Returns the affected pin if the session was pinned, or null otherwise.
     */
    recordRateLimit(
        sessionId: string,
        cooldownMs: number = DEFAULT_ENDPOINT_RATE_LIMIT_COOLDOWN_MS,
        nowMs: number = Date.now(),
    ): SessionEndpointPin | null {
        const pin = this.sessionPins.get(sessionId);
        if (!pin) return null;
        const effectiveCooldown = Number.isFinite(cooldownMs) && cooldownMs > 0
            ? cooldownMs
            : DEFAULT_ENDPOINT_RATE_LIMIT_COOLDOWN_MS;
        const key = ProviderEndpointPool.cooldownKey(pin.providerId, pin.baseUrl);
        const prev = this.cooldowns.get(key) ?? 0;
        this.cooldowns.set(key, Math.max(prev, nowMs + effectiveCooldown));
        this.sessionPins.delete(sessionId);
        return pin;
    }

    /** Inspect a session's current pin (for tracing and tests). */
    getPin(sessionId: string): SessionEndpointPin | null {
        const pin = this.sessionPins.get(sessionId);
        return pin ? { ...pin } : null;
    }

    /** Inspect the remaining cooldown (ms) for an endpoint (for tracing and tests). */
    getCooldownRemainingMs(providerId: string, baseUrl: string, nowMs: number = Date.now()): number {
        const until = this.cooldowns.get(ProviderEndpointPool.cooldownKey(providerId, baseUrl)) ?? 0;
        return Math.max(0, until - nowMs);
    }
}
