import { parseTerminalMarkupRuns } from "./formatting.js";
import {
    buildTranscriptMessageEntryLines,
    createBlankLine,
    flattenLineText,
    ownerKeyForOwner,
    selectActiveChat,
    shouldInsertChatSpacer,
} from "./selectors.js";

function decodeEscapedNewlines(value) {
    const text = String(value || "");
    if (!text.includes("\\n") || text.includes("\n")) return text;
    return text.replace(/\\n/g, "\n");
}

function lineText(line) {
    if (!line) return "";
    if (line.kind === "runs") return (line.runs || []).map((run) => run?.text || "").join("");
    if (typeof line.text === "string") return line.text;
    return "";
}

function isBoxTopLine(text) {
    const value = String(text || "").trim();
    return value.startsWith("┌") && value.endsWith("┐");
}

function isBoxBottomLine(text) {
    const value = String(text || "").trim();
    return value.startsWith("└") && value.endsWith("┘");
}

function isBoxDividerLine(text) {
    const value = String(text || "").trim();
    return value.startsWith("├") && value.endsWith("┤");
}

function isBoxContentLine(text) {
    const value = String(text || "").trim();
    return value.startsWith("│") && value.endsWith("│");
}

function extractCodeFenceLanguage(line) {
    const value = String(lineText(line) || "").trim();
    if (!isBoxTopLine(value)) return "";
    return value
        .slice(1, -1)
        .replace(/^─+/u, "")
        .replace(/─+$/u, "")
        .trim();
}

function extractCodeFenceLine(line) {
    if (line?.kind === "runs" && Array.isArray(line.runs) && line.runs.length >= 3) {
        return String(line.runs[1]?.text || "").replace(/\s+$/u, "");
    }
    const value = lineText(line);
    if (!isBoxContentLine(value)) return String(value || "");
    return String(value)
        .slice(1, -1)
        .replace(/\s+$/u, "");
}

function trimRunsEdgeWhitespace(runs = []) {
    const nextRuns = (runs || []).map((run) => ({ ...run }));
    if (nextRuns.length === 0) return nextRuns;
    nextRuns[0].text = String(nextRuns[0].text || "").replace(/^\s+/, "");
    nextRuns[nextRuns.length - 1].text = String(nextRuns[nextRuns.length - 1].text || "").replace(/\s+$/, "");
    return nextRuns.filter((run, index) => String(run.text || "").length > 0 || nextRuns.length === 1 || index === 0);
}

function extractFramedRuns(line, { fallbackColor = null } = {}) {
    if (line?.kind === "runs" && Array.isArray(line.runs) && line.runs.length >= 3) {
        return trimRunsEdgeWhitespace(line.runs.slice(1, -1));
    }
    const text = lineText(line)
        .replace(/^\s*[┌│]\s?/, "")
        .replace(/\s?[┐│]\s*$/, "")
        .replace(/^─+/, "")
        .replace(/─+$/, "")
        .trim();
    return [{ text, color: fallbackColor }];
}

function splitBoxTableCells(text) {
    const value = String(text || "").trim();
    if (!isBoxContentLine(value)) return [];
    return value
        .slice(1, -1)
        .split("│")
        .map((cell) => cell.trim());
}

function shouldJoinBoxTableFragmentsWithoutSpace(left = "", right = "") {
    const previous = String(left || "").trimEnd();
    const next = String(right || "").trimStart();
    if (!previous || !next) return false;

    const previousChar = previous.slice(-1);
    const nextChar = next[0];

    if (/^[,.;:!?%)\]}>]/u.test(nextChar)) return true;
    if (/^[._/\\-]/u.test(nextChar)) return true;
    if (/[([{<._/\\-]$/u.test(previousChar)) return true;
    if (/\.[A-Za-z0-9]{0,4}$/u.test(previous) && /^[A-Za-z0-9]/u.test(nextChar)) return true;

    return false;
}

function mergeBoxTableCellFragments(fragments = []) {
    const parts = (Array.isArray(fragments) ? fragments : [fragments])
        .map((fragment) => String(fragment || "").trim())
        .filter(Boolean);
    if (parts.length === 0) return "";

    return parts.slice(1).reduce((merged, fragment) => (
        shouldJoinBoxTableFragmentsWithoutSpace(merged, fragment)
            ? `${merged}${fragment}`
            : `${merged} ${fragment}`
    ), parts[0]);
}

function mergeBoxTableRowGroup(rowGroup = []) {
    const columnCount = Math.max(0, ...rowGroup.map((row) => row.length));
    return Array.from({ length: columnCount }, (_, columnIndex) => mergeBoxTableCellFragments(
        rowGroup
            .map((row) => String(row[columnIndex] || "").trim())
            .filter(Boolean),
    ));
}

export function normalizeTranscriptLines(lines) {
    const normalized = [];

    for (const line of lines || []) {
        if (line?.kind === "chatCall" || line?.callPreview !== undefined) {
            normalized.push(line);
            continue;
        }
        if (line?.kind === "assistantPreview" || line?.kind === "nativeTasks") {
            normalized.push(line);
            continue;
        }
        if (line?.kind === "markup") {
            const variants = line.splashAlt
                ? [{ text: line.value, variant: "desktop" }, { text: line.splashAlt, variant: "mobile" }]
                : [{ text: line.value, variant: null }];
            for (const v of variants) {
                for (const parsedLine of parseTerminalMarkupRuns(v.text || "")) {
                    normalized.push({ kind: "runs", runs: parsedLine, preserve: true, splashVariant: v.variant });
                }
            }
            continue;
        }
        if (
            line?.kind === "codeFence"
            || line?.kind === "markdownTable"
            || line?.kind === "cardStart"
            || line?.kind === "cardEnd"
            || line?.kind === "imageAttachments"
            || line?.kind === "turnControl"
            || line?.kind === "groupStart"
            || line?.kind === "groupEnd"
        ) {
            normalized.push(line);
            continue;
        }
        if (line?.kind === "runs") {
            const runs = Array.isArray(line.runs) ? line.runs : [];
            if (runs.length === 1) {
                const onlyRun = runs[0] || {};
                const decodedText = decodeEscapedNewlines(onlyRun.text || "");
                if (decodedText.includes("\n")) {
                    const fragments = decodedText.split("\n");
                    for (const fragment of fragments) {
                        normalized.push({
                            kind: "runs",
                            runs: [{ ...onlyRun, text: fragment }],
                        });
                    }
                    continue;
                }
                normalized.push({ kind: "runs", runs: [{ ...onlyRun, text: decodedText }] });
                continue;
            }
            normalized.push({
                kind: "runs",
                runs: runs.map((run) => ({
                    ...run,
                    text: decodeEscapedNewlines(run?.text || ""),
                })),
            });
            continue;
        }
        if (Array.isArray(line)) {
            normalized.push({ kind: "runs", runs: line });
            continue;
        }
        if (line && typeof line === "object" && typeof line.text === "string") {
            const decodedText = decodeEscapedNewlines(line.text);
            if (decodedText.includes("\n")) {
                const fragments = decodedText.split("\n");
                for (const fragment of fragments) {
                    normalized.push({ kind: "text", ...line, text: fragment });
                }
                continue;
            }
            normalized.push({ kind: "text", ...line, text: decodedText });
            continue;
        }
        normalized.push({ kind: "text", ...line });
    }
    return normalized;
}

export function parseStructuredTranscriptBlocks(lines = [], keyPrefix = null) {
    const blocks = [];
    const keyOf = (kind, fallbackId) => (
        keyPrefix ? `${keyPrefix}:${kind}:${fallbackId}` : `${kind}:${fallbackId}`
    );

    for (let index = 0; index < lines.length;) {
        const currentLine = lines[index];
        const blockIdx = blocks.length;

        if (currentLine?.kind === "nativeTasks") {
            blocks.push({ key: `native:${currentLine.group?.id ?? blockIdx}`, type: "nativeTasks", group: currentLine.group });
            index += 1;
            continue;
        }
        if (currentLine?.kind === "chatCall" || currentLine?.callPreview !== undefined) {
            const calls = [];
            while (index < lines.length) {
                const line = lines[index];
                if (line?.kind !== "chatCall" && line?.callPreview === undefined) break;
                calls.push(line.callPreview !== undefined
                    ? { ...line, text: line.callPreview, category: "Agent" }
                    : line);
                index += 1;
            }
            const groupKey = calls[0]?.callKey ?? keyOf("calls", blockIdx);
            blocks.push({ key: `calls:${groupKey}`, type: "chatCallGroup", groupKey, calls });
            continue;
        }

        if (currentLine?.kind === "assistantPreview") {
            blocks.push({
                key: currentLine.previewKey || keyOf("assistantPreview", blockIdx),
                type: "assistantPreview",
                line: currentLine,
            });
            index += 1;
            continue;
        }

        if (currentLine?.preserve) {
            const variant = currentLine.splashVariant || null;
            const preserveLines = [];
            while (index < lines.length && lines[index]?.preserve && (lines[index].splashVariant || null) === variant) {
                preserveLines.push(lines[index]);
                index += 1;
            }
            blocks.push({
                key: keyOf("preserve", `${variant || "std"}:${blockIdx}`),
                type: "preserve",
                lines: preserveLines,
                splashVariant: variant,
            });
            continue;
        }

        if (currentLine?.kind === "turnControl") {
            const control = currentLine.control || {};
            blocks.push({
                key: `control:${control.controlKind}:${control.seq ?? keyOf("tc", blockIdx)}`,
                type: "turnControl",
                control,
            });
            index += 1;
            continue;
        }

        if (currentLine?.kind === "groupStart") {
            const innerLines = [];
            let depth = 1;
            index += 1;
            while (index < lines.length) {
                const kind = lines[index]?.kind;
                if (kind === "groupStart") depth += 1;
                if (kind === "groupEnd" && --depth === 0) break;
                innerLines.push(lines[index]);
                index += 1;
            }
            if (index < lines.length) index += 1;
            const clientMessageIds = Array.isArray(currentLine.clientMessageIds) ? currentLine.clientMessageIds : [];
            const groupKey = keyPrefix ? `group:${keyPrefix}` : `group:${clientMessageIds[0] || blockIdx}`;
            blocks.push({
                key: groupKey,
                type: "group",
                group: currentLine.group || "",
                clientMessageIds,
                blocks: parseStructuredTranscriptBlocks(innerLines, groupKey),
            });
            continue;
        }
        if (currentLine?.kind === "groupEnd") {
            index += 1;
            continue;
        }

        if (currentLine?.kind === "cardStart") {
            const innerLines = [];
            index += 1;
            while (index < lines.length && lines[index]?.kind !== "cardEnd") {
                innerLines.push(lines[index]);
                index += 1;
            }
            if (index < lines.length) index += 1;
            if (index < lines.length && lineText(lines[index]).trim().length === 0) {
                index += 1;
            }
            const cardKey = currentLine.cardKey || null;
            const resolvedKey = cardKey ? `card:${cardKey}` : keyOf("card", blockIdx);
            blocks.push({
                key: resolvedKey,
                type: "card",
                cardKey,
                headerRuns: Array.isArray(currentLine.runs) ? currentLine.runs : [],
                borderColor: currentLine.borderColor || "gray",
                blocks: parseStructuredTranscriptBlocks(innerLines, resolvedKey),
            });
            continue;
        }

        if (currentLine?.kind === "imageAttachments") {
            blocks.push({
                key: keyOf("imageAttachments", blockIdx),
                type: "imageAttachments",
                sessionId: currentLine.sessionId || null,
                attachments: Array.isArray(currentLine.attachments) ? currentLine.attachments : [],
            });
            index += 1;
            continue;
        }

        if (currentLine?.kind === "codeFence") {
            blocks.push({
                key: keyOf("code", blockIdx),
                type: "code",
                language: currentLine.language || "text",
                content: String(currentLine.content ?? ""),
            });
            index += 1;
            continue;
        }

        if (currentLine?.kind === "markdownTable") {
            blocks.push({
                key: keyOf("table", blockIdx),
                type: "table",
                headerRows: Array.isArray(currentLine.header) && currentLine.header.length > 0
                    ? [currentLine.header]
                    : [],
                bodyRows: Array.isArray(currentLine.rows) ? currentLine.rows : [],
            });
            index += 1;
            continue;
        }

        const currentText = lineText(currentLine);

        if (isBoxTopLine(currentText) && currentText.includes("┬")) {
            const headerRows = [];
            const bodyRows = [];
            let currentRowGroup = [];
            let inHeader = true;
            index += 1;

            while (index < lines.length) {
                const nextLine = lines[index];
                const nextText = lineText(nextLine);
                if (isBoxBottomLine(nextText)) {
                    if (currentRowGroup.length > 0) {
                        const mergedRow = mergeBoxTableRowGroup(currentRowGroup);
                        if (mergedRow.length > 0) {
                            if (inHeader) headerRows.push(mergedRow);
                            else bodyRows.push(mergedRow);
                        }
                    }
                    index += 1;
                    break;
                }
                if (isBoxDividerLine(nextText)) {
                    if (currentRowGroup.length > 0) {
                        const mergedRow = mergeBoxTableRowGroup(currentRowGroup);
                        if (mergedRow.length > 0) {
                            if (inHeader) headerRows.push(mergedRow);
                            else bodyRows.push(mergedRow);
                        }
                    }
                    currentRowGroup = [];
                    inHeader = false;
                    index += 1;
                    continue;
                }
                if (isBoxContentLine(nextText)) {
                    const cells = splitBoxTableCells(nextText);
                    if (cells.length > 0) {
                        currentRowGroup.push(cells);
                    }
                }
                index += 1;
            }

            blocks.push({ key: keyOf("table", blockIdx), type: "table", headerRows, bodyRows });
            continue;
        }

        if (
            currentLine?.kind === "runs"
            && Array.isArray(currentLine.runs)
            && currentLine.runs.length === 1
            && isBoxTopLine(currentText)
        ) {
            const language = extractCodeFenceLanguage(currentLine);
            const codeLines = [];
            index += 1;

            while (index < lines.length) {
                const nextLine = lines[index];
                const nextText = lineText(nextLine);
                if (isBoxBottomLine(nextText)) {
                    index += 1;
                    break;
                }
                if (isBoxContentLine(nextText)) {
                    codeLines.push(extractCodeFenceLine(nextLine));
                } else {
                    codeLines.push(lineText(nextLine));
                }
                index += 1;
            }

            if (index < lines.length && lineText(lines[index]).trim().length === 0) {
                index += 1;
            }

            blocks.push({
                key: keyOf("code", blockIdx),
                type: "code",
                language: language || "text",
                content: codeLines.join("\n"),
            });
            continue;
        }

        if (
            currentLine?.kind === "runs"
            && Array.isArray(currentLine.runs)
            && currentLine.runs.length > 2
            && isBoxTopLine(currentText)
        ) {
            const headerRuns = extractFramedRuns(currentLine);
            const borderColor = currentLine.runs[0]?.color || "gray";
            const bodyLines = [];
            index += 1;

            while (index < lines.length) {
                const nextLine = lines[index];
                const nextText = lineText(nextLine);
                if (isBoxBottomLine(nextText)) {
                    index += 1;
                    break;
                }
                if (isBoxContentLine(nextText)) {
                    bodyLines.push(extractFramedRuns(nextLine));
                } else {
                    bodyLines.push(nextLine?.kind === "runs"
                        ? nextLine.runs
                        : [{ text: lineText(nextLine), color: nextLine?.color || null }]);
                }
                index += 1;
            }

            if (index < lines.length && lineText(lines[index]).trim().length === 0) {
                index += 1;
            }

            blocks.push({ key: keyOf("card", blockIdx), type: "card", headerRuns, bodyLines, borderColor });
            continue;
        }

        blocks.push({ key: keyOf("line", blockIdx), type: "line", line: currentLine });
        index += 1;
    }

    return blocks;
}

const blocksByMessage = new WeakMap();
const fallbackMessageIds = new WeakMap();
let nextFallbackMessageId = 1;

function stableMessageKey(message, index) {
    if (message && typeof message === "object") {
        if (typeof message.id === "string" && message.id) return `m:${message.id}`;
        if (typeof message.messageId === "string" && message.messageId) return `mid:${message.messageId}`;
        if (typeof message.liveKey === "string" && message.liveKey) return `live:${message.liveKey}`;
        if (typeof message.callKey === "string" && message.callKey) return `call:${message.callKey}`;
        if (Array.isArray(message.clientMessageIds) && message.clientMessageIds[0]) {
            return `cm:${message.clientMessageIds[0]}`;
        }
        if (Number.isSafeInteger(message.seq)) return `seq:${message.seq}`;
        let assigned = fallbackMessageIds.get(message);
        if (!assigned) {
            assigned = `obj:${nextFallbackMessageId++}`;
            fallbackMessageIds.set(message, assigned);
        }
        return assigned;
    }
    return `idx:${index}`;
}

function getMessageEntry(message, sessionId, buildOptions, contextKey, msgKey) {
    if (message && typeof message === "object") {
        let byContext = blocksByMessage.get(message);
        const cached = byContext?.get(contextKey);
        if (cached) return cached;

        const rawLines = buildTranscriptMessageEntryLines(message, sessionId, 120, buildOptions);
        const visibleLines = rawLines.filter((line) => !line?.canvasUpdate);
        const normalized = normalizeTranscriptLines(visibleLines);
        const blocks = parseStructuredTranscriptBlocks(normalized, msgKey);
        const lastRawNonEmpty = rawLines.length > 0 && flattenLineText(rawLines[rawLines.length - 1]).trim().length > 0;
        const entry = { blocks, lastRawNonEmpty };

        if (!byContext) {
            byContext = new Map();
            blocksByMessage.set(message, byContext);
        }
        if (byContext.size >= 4) byContext.delete(byContext.keys().next().value);
        byContext.set(contextKey, entry);
        return entry;
    }
    const rawLines = buildTranscriptMessageEntryLines(message, sessionId, 120, buildOptions);
    const visibleLines = rawLines.filter((line) => !line?.canvasUpdate);
    const normalized = normalizeTranscriptLines(visibleLines);
    const blocks = parseStructuredTranscriptBlocks(normalized, msgKey);
    const lastRawNonEmpty = rawLines.length > 0 && flattenLineText(rawLines[rawLines.length - 1]).trim().length > 0;
    return { blocks, lastRawNonEmpty };
}

const TRANSCRIPT_BLOCKS_MEMO_MAX = 4;
let transcriptBlocksMemo = [];
const mergedCallRunMemo = new WeakMap();

function finalizeChatCallGroupRun(firstWithKey, parts) {
    if (parts.length === 1) return firstWithKey;
    const anchor = parts[0];
    const cachedList = mergedCallRunMemo.get(anchor);
    if (cachedList) {
        for (const cached of cachedList) {
            if (cached.key === firstWithKey.key
                && cached.parts.length === parts.length
                && cached.parts.every((part, idx) => part === parts[idx])) {
                return cached.merged;
            }
        }
    }
    const calls = [];
    for (const part of parts) {
        if (Array.isArray(part.calls)) calls.push(...part.calls);
    }
    const merged = {
        ...firstWithKey,
        calls,
    };
    // Keep at most 2 variants per run-head block (e.g. normal vs key-deduped)
    // and overwrite in place as a live run appends calls — O(n) retained slots,
    // zero intermediate prefix retention.
    const nextList = cachedList
        ? [{ key: firstWithKey.key, parts: parts.slice(), merged }, ...cachedList.filter((c) => c.key !== firstWithKey.key)].slice(0, 2)
        : [{ key: firstWithKey.key, parts: parts.slice(), merged }];
    mergedCallRunMemo.set(anchor, nextList);
    return merged;
}

export function selectTranscriptBlocks(state, options = {}) {
    const memoSessionId = state?.sessions?.activeSessionId ?? null;
    const memoSession = memoSessionId ? state?.sessions?.byId?.[memoSessionId] ?? null : null;
    const isGroup = Boolean(memoSession?.isGroup);
    const memoKey = {
        sessionId: memoSessionId,
        session: memoSession,
        byId: isGroup ? (state?.sessions?.byId ?? null) : null,
        chat: state?.history?.bySessionId?.get?.(memoSessionId)?.chat ?? null,
        events: memoSession?.chatWarnings?.length || memoSession?.error || memoSession?.pendingQuestion
            ? state?.history?.bySessionId?.get?.(memoSessionId)?.events ?? null : null,
        branding: state?.branding ?? null,
        principal: state?.auth?.principal ?? null,
        inputPolicy: memoSession?.pendingQuestion ? state?.ui?.workflowInputPolicies?.[memoSessionId] ?? null : null,
        workflowTestMode: state?.ui?.workflowTestMode === true,
    };

    for (const entry of transcriptBlocksMemo) {
        if (entry.sessionId === memoKey.sessionId
            && entry.session === memoKey.session
            && entry.byId === memoKey.byId
            && entry.chat === memoKey.chat
            && entry.events === memoKey.events
            && entry.inputPolicy === memoKey.inputPolicy
            && entry.workflowTestMode === memoKey.workflowTestMode
            && entry.branding === memoKey.branding
            && entry.principal === memoKey.principal) {
            return entry.blocks;
        }
    }

    const memoize = (blocks) => {
        transcriptBlocksMemo.unshift({ ...memoKey, blocks });
        if (transcriptBlocksMemo.length > TRANSCRIPT_BLOCKS_MEMO_MAX) {
            transcriptBlocksMemo.length = TRANSCRIPT_BLOCKS_MEMO_MAX;
        }
        return blocks;
    };

    const messages = selectActiveChat(state);
    if (!messages || messages.length === 0) {
        return memoize([{ key: "empty:no-messages", type: "line", line: { kind: "text", text: "No messages yet.", color: "gray" } }]);
    }

    const viewerKey = ownerKeyForOwner(state?.auth?.principal);
    const ownerKey = ownerKeyForOwner(memoSession?.owner);
    const sharedContext = Boolean(memoSession && (
        (memoSession.visibility && memoSession.visibility !== "private")
        || (ownerKey && viewerKey && ownerKey !== viewerKey)
        || (viewerKey && messages.some((message) => message?.role === "user"
            && message?.sender?.kind === "user"
            && ownerKeyForOwner(message.sender)
            && ownerKeyForOwner(message.sender) !== viewerKey))
    ));
    const buildOptions = {
        tableMode: "sentinel",
        ...(viewerKey ? { viewerKey } : {}),
        ...(ownerKey ? { ownerKey } : {}),
        ...(sharedContext ? { sharedContext: true } : {}),
    };
    const contextKey = `${viewerKey || ""}\u0001${ownerKey || ""}\u0001${sharedContext ? 1 : 0}\u0001${memoSessionId || ""}`;

    const blocks = [];
    const usedKeys = new Set();
    let pendingCallRun = null;
    const flushPendingCallRun = () => {
        if (!pendingCallRun) return;
        blocks[pendingCallRun.index] = finalizeChatCallGroupRun(pendingCallRun.firstWithKey, pendingCallRun.parts);
        pendingCallRun = null;
    };
    const pushBlock = (block) => {
        let key = block.key || `b:${blocks.length}`;
        if (usedKeys.has(key)) {
            let suffix = 2;
            while (usedKeys.has(`${key}#${suffix}`)) suffix += 1;
            key = `${key}#${suffix}`;
            usedKeys.add(key);
            blocks.push({ ...block, key });
            return;
        }
        usedKeys.add(key);
        blocks.push(block);
    };

    for (let index = 0; index < messages.length; index += 1) {
        const message = messages[index];
        const msgKey = stableMessageKey(message, index);
        const entry = getMessageEntry(message, memoSessionId, buildOptions, contextKey, msgKey);

        for (const block of entry.blocks) {
            // Merge adjacent chatCallGroup blocks across consecutive chat-call
            // messages in a single O(k) pass per run without retaining prefixes.
            if (block.type === "chatCallGroup") {
                if (pendingCallRun) {
                    pendingCallRun.parts.push(block);
                } else {
                    pushBlock(block);
                    pendingCallRun = {
                        index: blocks.length - 1,
                        firstWithKey: blocks[blocks.length - 1],
                        parts: [block],
                    };
                }
            } else {
                flushPendingCallRun();
                pushBlock(block);
            }
        }

        const nextMessage = messages[index + 1];
        if (nextMessage && shouldInsertChatSpacer(message, nextMessage) && entry.lastRawNonEmpty) {
            flushPendingCallRun();
            const blank = createBlankLine();
            pushBlock({
                key: `spacer:${msgKey}`,
                type: "line",
                line: { kind: "text", ...blank },
            });
        }
    }
    flushPendingCallRun();

    if (blocks.length === 0) {
        return memoize([{ key: "empty:no-messages", type: "line", line: { kind: "text", text: "No messages yet.", color: "gray" } }]);
    }
    return memoize(blocks);
}
