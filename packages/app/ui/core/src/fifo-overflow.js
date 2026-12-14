const DEFAULT_MAX_ITEM_BYTES = 61_440;

function sanitizeToken(value) {
    return String(value ?? "").replace(/\s+/g, " ").trim();
}

function uniqueStrings(values) {
    const seen = new Set();
    const result = [];
    for (const raw of values) {
        if (typeof raw !== "string") continue;
        const clean = sanitizeToken(raw);
        if (!clean || seen.has(clean)) continue;
        seen.add(clean);
        result.push(clean);
    }
    return result;
}

function listStrings(arrayValue, singleValue) {
    if (Array.isArray(arrayValue)) {
        return arrayValue
            .filter((entry) => typeof entry === "string")
            .map(sanitizeToken)
            .filter(Boolean);
    }
    if (typeof singleValue === "string") {
        const clean = sanitizeToken(singleValue);
        return clean ? [clean] : [];
    }
    return [];
}

/**
 * Normalize a durable `session.fifo_overflow` event payload into stable,
 * sanitized fields. Handles partial or legacy shapes without throwing.
 */
export function normalizeFifoOverflowData(data) {
    const source = data && typeof data === "object" ? data : {};
    const clientMessageIds = uniqueStrings(listStrings(source.clientMessageIds, source.clientMessageId));
    const kinds = listStrings(source.kinds, source.kind);
    const reasons = listStrings(source.reasons, source.reason);
    const rawCount = Number(source.lostCount);
    const lostCount = Number.isFinite(rawCount) && rawCount > 0
        ? Math.floor(rawCount)
        : Math.max(reasons.length, kinds.length, clientMessageIds.length, 1);
    const rawMax = Number(source.maxItemBytes);
    const maxItemBytes = Number.isFinite(rawMax) && rawMax > 0 ? Math.floor(rawMax) : null;
    return {
        lostCount,
        clientMessageIds,
        kinds,
        reasons,
        maxItemBytes,
    };
}

export function formatFifoOverflowByteLimit(maxItemBytes) {
    const bytes = Number(maxItemBytes);
    if (!Number.isFinite(bytes) || bytes <= 0) return null;
    if (bytes % 1024 === 0) return `${bytes / 1024} KiB`;
    return `${bytes.toLocaleString("en-US")} bytes`;
}

function isMessageKind(kind) {
    return kind === "prompt" || kind === "answer";
}

function itemNoun(kinds, count) {
    if (kinds.length > 0 && kinds.every((kind) => kind === "prompt")) {
        return count === 1 ? "message" : "messages";
    }
    if (kinds.length > 0 && kinds.every((kind) => kind === "answer")) {
        return count === 1 ? "answer" : "answers";
    }
    if (kinds.length > 0 && kinds.every((kind) => kind === "timer")) {
        return count === 1 ? "timer" : "timers";
    }
    return count === 1 ? "item" : "items";
}

export function formatFifoOverflowTitle(overflow) {
    const normalized = normalizeFifoOverflowData(overflow);
    const affectsMessages = normalized.clientMessageIds.length > 0
        || normalized.kinds.length === 0
        || normalized.kinds.some(isMessageKind);
    if (affectsMessages) {
        return normalized.lostCount === 1 ? "Message not delivered" : "Messages not delivered";
    }
    return normalized.lostCount === 1 ? "Queued item not delivered" : "Queued items not delivered";
}

function formatReasonPhrase(normalized) {
    const { lostCount, kinds, reasons, maxItemBytes } = normalized;
    const limit = formatFifoOverflowByteLimit(maxItemBytes) || formatFifoOverflowByteLimit(DEFAULT_MAX_ITEM_BYTES);
    const noun = itemNoun(kinds, lostCount);

    if (reasons.length === 0) {
        return `${lostCount} ${noun} could not be stored in the session queue`;
    }

    const counts = new Map();
    for (const reason of reasons) {
        counts.set(reason, (counts.get(reason) || 0) + 1);
    }

    if (counts.size === 1) {
        const [onlyReason] = counts.keys();
        if (onlyReason === "too-large") {
            return `${lostCount} ${noun} exceeded the ${limit} limit (too-large)`;
        }
        if (onlyReason === "full") {
            return `${lostCount} ${noun} dropped because the session queue is full (full)`;
        }
        return `${lostCount} ${noun} refused by the session queue (${onlyReason})`;
    }

    const parts = [];
    for (const [reason, count] of counts.entries()) {
        if (reason === "too-large") {
            parts.push(`${count} exceeded the ${limit} limit (too-large)`);
        } else if (reason === "full") {
            parts.push(`${count} dropped because the session queue is full (full)`);
        } else {
            parts.push(`${count} refused (${reason})`);
        }
    }
    return parts.join(", ");
}

function formatInlineIds(clientMessageIds, maxInline = 4) {
    if (!Array.isArray(clientMessageIds) || clientMessageIds.length === 0) return "";
    const label = clientMessageIds.length === 1 ? "ID" : "IDs";
    if (clientMessageIds.length <= maxInline) {
        return `${label}: ${clientMessageIds.join(", ")}`;
    }
    const shown = clientMessageIds.slice(0, maxInline).join(", ");
    return `${label}: ${shown} (+${clientMessageIds.length - maxInline} more)`;
}

export function formatFifoOverflowSummary(overflow) {
    const normalized = normalizeFifoOverflowData(overflow);
    const reasonPhrase = formatReasonPhrase(normalized);
    const idsPart = formatInlineIds(normalized.clientMessageIds);
    return idsPart ? `${reasonPhrase} · ${idsPart}` : reasonPhrase;
}

export function formatFifoOverflowBody(overflow) {
    const normalized = normalizeFifoOverflowData(overflow);
    const { lostCount, clientMessageIds, kinds, reasons, maxItemBytes } = normalized;
    const uniqueReasons = uniqueStrings(reasons);
    const limit = formatFifoOverflowByteLimit(maxItemBytes) || formatFifoOverflowByteLimit(DEFAULT_MAX_ITEM_BYTES);
    const hasTooLarge = uniqueReasons.includes("too-large");
    const hasFull = uniqueReasons.includes("full");

    const lines = [
        `${formatReasonPhrase(normalized)}.`,
        "",
    ];

    if (uniqueReasons.length > 0) {
        const reasonTokens = uniqueReasons.map((r) => `\`${r}\``).join(", ");
        const limitSuffix = hasTooLarge
            ? ` (limit: ${limit}${maxItemBytes ? ` / ${maxItemBytes.toLocaleString("en-US")} bytes` : ""})`
            : "";
        lines.push(`- **Reason:** ${reasonTokens}${limitSuffix}`);
    }
    lines.push(`- **Lost items:** ${lostCount}${kinds.length > 0 ? ` (${kinds.join(", ")})` : ""}`);
    if (clientMessageIds.length > 0) {
        lines.push(`- **Affected client message IDs:** ${clientMessageIds.map((id) => `\`${id}\``).join(", ")}`);
    } else {
        lines.push("- **Affected client message IDs:** None");
    }

    let nextStep = "Send the message again when ready.";
    if (hasTooLarge && hasFull) {
        nextStep = `Shorten messages over ${limit} and wait for queued work to drain before resending.`;
    } else if (hasTooLarge) {
        nextStep = `Shorten the message below ${limit} and send it again.`;
    } else if (hasFull) {
        nextStep = "Wait for queued work to finish, then send the message again.";
    }
    lines.push(`- **Next step:** ${nextStep}`);
    return lines.join("\n");
}

export function formatFifoOverflowActivityDetail(data) {
    return formatFifoOverflowSummary(normalizeFifoOverflowData(data));
}

export function formatFifoOverflowItemNotice(overflowNotice) {
    if (!overflowNotice || typeof overflowNotice !== "object") {
        return "Refused by session queue";
    }
    const uniqueReasons = uniqueStrings(listStrings(overflowNotice.reasons, overflowNotice.reason));
    const limit = formatFifoOverflowByteLimit(overflowNotice.maxItemBytes) || formatFifoOverflowByteLimit(DEFAULT_MAX_ITEM_BYTES);
    if (uniqueReasons.length === 1 && uniqueReasons[0] === "too-large") {
        return `Exceeded the ${limit} limit (too-large)`;
    }
    if (uniqueReasons.length === 1 && uniqueReasons[0] === "full") {
        return "Session queue was full (full)";
    }
    if (uniqueReasons.includes("too-large") && uniqueReasons.includes("full")) {
        return `Exceeded the ${limit} limit or session queue was full (${uniqueReasons.join(", ")})`;
    }
    if (uniqueReasons.length > 0) {
        return `Refused by session queue (${uniqueReasons.join(", ")})`;
    }
    return "Refused by session queue";
}

export function buildFifoOverflowItem(event, time, createdAt) {
    const normalized = normalizeFifoOverflowData(event?.data);
    return {
        id: `${event.sessionId}:${event.seq}:fifo-overflow`,
        kind: "fifo-overflow",
        role: "system",
        ...normalized,
        text: formatFifoOverflowSummary(normalized),
        time,
        createdAt,
    };
}
