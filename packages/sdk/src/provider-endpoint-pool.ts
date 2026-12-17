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
        /(?:\b(?:http|status|code|error)\b[^0-9]{0,12}429\b|\b429\s+too many requests\b)/i.test(text)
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
 * Parse a duration token such as `"67"`, `"500ms"`, `"6m0s"`, `"1m30s"`,
 * `"2h1m5s"` into whole seconds (rounded up). Returns null when unparseable.
 */
function parseDurationToSeconds(raw: string, defaultUnit: "s" | "ms" = "s"): number | null {
    const trimmed = raw.trim().toLowerCase();
    if (!trimmed) return null;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
        const n = Number(trimmed);
        if (!Number.isFinite(n) || n <= 0) return null;
        return Math.ceil(defaultUnit === "ms" ? n / 1000 : n);
    }
    const tokenRe = /(\d+(?:\.\d+)?)\s*(milliseconds?|ms|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)/g;
    let totalMs = 0;
    let matchedLen = 0;
    let m: RegExpExecArray | null;
    while ((m = tokenRe.exec(trimmed)) !== null) {
        if (m.index !== matchedLen) return null;
        matchedLen += m[0].length;
        const val = Number(m[1]);
        if (!Number.isFinite(val) || val < 0) return null;
        const unit = m[2];
        if (unit === "ms" || unit.startsWith("millisecond")) totalMs += val;
        else if (unit === "s" || unit.startsWith("sec")) totalMs += val * 1000;
        else if (unit === "m" || unit.startsWith("min")) totalMs += val * 60_000;
        else if (unit === "h" || unit.startsWith("hr") || unit.startsWith("hour")) totalMs += val * 3_600_000;
        // Skip optional whitespace between multi-unit tokens (e.g. "1m 30s").
        while (matchedLen < trimmed.length && /\s/.test(trimmed[matchedLen])) matchedLen++;
    }
    if (matchedLen !== trimmed.length || totalMs <= 0) return null;
    return Math.ceil(totalMs / 1000);
}

/**
 * Extract a reset/retry-after hint in seconds from a rate-limit error message
 * when available (`retry-after-ms`, `x-ratelimit-reset-tokens`, `retry after N s`).
 * Supports plain numbers, Go-style duration tokens (`500ms`, `6m0s`, `1m30s`),
 * and space-separated units (`500 ms`, `2 minutes`).
 * Bounded to [1, RATE_LIMIT_MAX_HINT_SECONDS].
 */
export function parseRateLimitRetryAfterSeconds(message?: string): number | null {
    const text = String(message || "");
    if (!text) return null;

    const unitPart = "(?:milliseconds?|ms|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])";
    const durationGroup = `([0-9]+(?:\\.[0-9]+)?(?:\\s*${unitPart})?(?:\\s*[0-9]+(?:\\.[0-9]+)?\\s*${unitPart})*)`;
    const resetTokens = new RegExp(`x-ratelimit-reset-tokens["'\\s:=]+${durationGroup}`, "i").exec(text);
    const retryAfterMs = /retry-after-ms["'\s:=]+(\d+(?:\.\d+)?)/i.exec(text);
    const retryAfterSec = new RegExp(`retry[- ]after(?:-seconds)?["'\\s:=]+${durationGroup}`, "i").exec(text);

    let bestSeconds = 0;
    if (resetTokens) {
        const val = parseDurationToSeconds(resetTokens[1], "s");
        if (val !== null && val > bestSeconds) bestSeconds = val;
    }
    if (retryAfterMs) {
        const val = parseDurationToSeconds(retryAfterMs[1], "ms");
        if (val !== null && val > bestSeconds) bestSeconds = val;
    }
    if (retryAfterSec) {
        const val = parseDurationToSeconds(retryAfterSec[1], "s");
        if (val !== null && val > bestSeconds) bestSeconds = val;
    }
    if (bestSeconds <= 0) return null;
    return Math.min(RATE_LIMIT_MAX_HINT_SECONDS, Math.max(1, bestSeconds));
}

export interface EndpointReservation {
    readonly id: number;
    readonly sessionId: string;
    readonly pin: SessionEndpointPin;
    readonly totalEndpoints: number;
}

export class ProviderEndpointPool {
    private readonly sessionPins = new Map<string, SessionEndpointPin>();
    private readonly reservations = new Map<number, EndpointReservation>();
    private readonly cooldowns = new Map<string, number>();
    private readonly rrCursor = new Map<string, number>();
    private nextReservationId = 1;

    private static cooldownKey(providerId: string, baseUrl: string): string {
        return `${providerId}\0${baseUrl}`;
    }

    /**
     * Pick an endpoint candidate for `sessionId` under `providerId` WITHOUT
     * mutating `sessionPins`, `reservations`, or `rrCursor`. Counts both
     * committed `sessionPins` and in-flight `reservations` toward active load.
     */
    pickForSession<T extends EndpointCandidate>(
        sessionId: string,
        providerId: string,
        candidates: readonly T[],
        nowMs: number = Date.now(),
    ): { candidate: T; endpointIndex: number; reusedPin: boolean; pin: SessionEndpointPin } {
        if (candidates.length === 0) {
            throw new Error(`Provider "${providerId}" has no configured endpoints.`);
        }

        const existing = this.sessionPins.get(sessionId);
        if (existing && existing.providerId === providerId) {
            const idx = candidates.findIndex((c) => c.baseUrl === existing.baseUrl);
            if (idx >= 0) {
                return {
                    candidate: candidates[idx],
                    endpointIndex: idx,
                    reusedPin: true,
                    pin: { providerId, endpointIndex: idx, baseUrl: existing.baseUrl },
                };
            }
        }

        if (candidates.length === 1) {
            return {
                candidate: candidates[0],
                endpointIndex: 0,
                reusedPin: false,
                pin: { providerId, endpointIndex: 0, baseUrl: candidates[0].baseUrl },
            };
        }

        // Count live pinned sessions AND in-flight reservations per endpoint for this provider.
        const activeCounts = new Array<number>(candidates.length).fill(0);
        const countedSessions = new Set<string>();
        for (const [sid, pin] of this.sessionPins.entries()) {
            if (sid === sessionId || pin.providerId !== providerId) continue;
            const idx = candidates.findIndex((c) => c.baseUrl === pin.baseUrl);
            if (idx >= 0) {
                activeCounts[idx] += 1;
                countedSessions.add(sid);
            }
        }
        for (const res of this.reservations.values()) {
            if (res.sessionId === sessionId || res.pin.providerId !== providerId) continue;
            if (countedSessions.has(res.sessionId)) continue;
            const idx = candidates.findIndex((c) => c.baseUrl === res.pin.baseUrl);
            if (idx >= 0) {
                activeCounts[idx] += 1;
                countedSessions.add(res.sessionId);
            }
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

        return {
            candidate: candidates[chosen],
            endpointIndex: chosen,
            reusedPin: false,
            pin: {
                providerId,
                endpointIndex: chosen,
                baseUrl: candidates[chosen].baseUrl,
            },
        };
    }

    /**
     * Reserve an endpoint for an in-flight session open (`getOrCreate`).
     * Counts immediately toward active load and advances `rrCursor` so
     * concurrent session starts/rehydrations spread across endpoints, while
     * staying separate from `sessionPins` so intermediate `_forgetWarmSession`
     * calls cannot clobber it and failed opens can release it in `finally`.
     */
    reserveForSession<T extends EndpointCandidate>(
        sessionId: string,
        providerId: string,
        candidates: readonly T[],
        nowMs: number = Date.now(),
    ): { candidate: T; endpointIndex: number; reusedPin: boolean; reservation: EndpointReservation } {
        const picked = this.pickForSession(sessionId, providerId, candidates, nowMs);
        if (!picked.reusedPin && candidates.length > 1) {
            this.rrCursor.set(providerId, (picked.endpointIndex + 1) % candidates.length);
        }
        const reservation: EndpointReservation = {
            id: this.nextReservationId++,
            sessionId,
            pin: { ...picked.pin },
            totalEndpoints: candidates.length,
        };
        this.reservations.set(reservation.id, reservation);
        return {
            candidate: picked.candidate,
            endpointIndex: picked.endpointIndex,
            reusedPin: picked.reusedPin,
            reservation,
        };
    }

    /** Promote an in-flight reservation into a committed warm session pin. */
    commitReservation(reservation: EndpointReservation): void {
        this.reservations.delete(reservation.id);
        this.sessionPins.set(reservation.sessionId, { ...reservation.pin });
    }

    /** Release an uncommitted in-flight reservation (safe/idempotent in `finally`). */
    releaseReservation(reservation: EndpointReservation): void {
        this.reservations.delete(reservation.id);
    }

    /** Commit a previously picked pin once the warm session is established. */
    commitPin(sessionId: string, pin: SessionEndpointPin, totalEndpoints?: number): void {
        const prev = this.sessionPins.get(sessionId);
        const changed = !prev || prev.providerId !== pin.providerId || prev.baseUrl !== pin.baseUrl;
        this.sessionPins.set(sessionId, { ...pin });
        if (changed && totalEndpoints && totalEndpoints > 1) {
            this.rrCursor.set(pin.providerId, (pin.endpointIndex + 1) % totalEndpoints);
        }
    }

    /**
     * Select and immediately commit an endpoint candidate for `sessionId`
     * under `providerId`.
     */
    selectForSession<T extends EndpointCandidate>(
        sessionId: string,
        providerId: string,
        candidates: readonly T[],
        nowMs: number = Date.now(),
    ): { candidate: T; endpointIndex: number; reusedPin: boolean } {
        const picked = this.pickForSession(sessionId, providerId, candidates, nowMs);
        this.commitPin(sessionId, picked.pin, candidates.length);
        return {
            candidate: picked.candidate,
            endpointIndex: picked.endpointIndex,
            reusedPin: picked.reusedPin,
        };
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
