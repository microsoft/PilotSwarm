/**
 * Distiller Tools — the regen-distiller service session's toolset.
 *
 * One tool: `read_transcript_page`, which pages through the ARCHIVED
 * transcript (`transcript-e<E>-<attemptId>.jsonl`) of the session the
 * distiller serves. The security model is CMS truth, not registration-time
 * gating: the tool is registered on every worker (any pod can host the
 * distiller's turn), but at call time it requires the CALLER's session row
 * to carry `service_kind = "regen-distiller"` and reads only from that
 * row's `service_of` session, only artifacts matching the archive name
 * shape. A spoofed session named "regen-distiller" has no service columns
 * (they are set exclusively by the worker's spawn activity) and gets
 * nothing.
 *
 * Before each read it also checks that the caller is the distiller the worker assigned to that archive (its id is
 * derived from the served session, the epoch and the attempt: distillerSessionIdFor), and, when either session is in an
 * owner-bound (Run-as-me) tree, that both are in the same persisted tree. A failed lookup refuses. Every identity runs the
 * same pager under the same checks.
 *
 * @internal
 */
import { declareBuiltinToolIdentities } from "./identity-registry.js";
import { defineTool } from "@github/copilot-sdk";
import type { Tool } from "@github/copilot-sdk";
import type { ArtifactStore } from "./session-store.js";
import type { SessionCatalog } from "./cms.js";
import { createHash } from "node:crypto";

export const REGEN_DISTILLER_SERVICE_KIND = "regen-distiller";

/** Archive artifact name shape — the ONLY thing the pager will open. */
const ARCHIVE_NAME_RE = /^transcript-e\d+-[A-Za-z0-9._:-]+\.jsonl$/;
/** Epoch and attempt of an archive name or one of its chunks (regen-worker archiveName / archiveChunkName). */
const ARCHIVE_PARTS_RE = /^transcript-e(\d+)-([A-Za-z0-9._:-]+?)(?:\.part\d{3,})?\.jsonl$/;

/**
 * The id of the distiller session the worker creates for one regeneration attempt of one served session: deterministic,
 * so an activity retry reuses the same session, and the pager can check that its caller is the distiller assigned to the
 * archive it asks for.
 */
export function distillerSessionIdFor(sessionId: string, epoch: number, attemptId: string): string {
    const digest = createHash("sha1")
        .update(`ps-regen-distiller:${sessionId}:e${epoch}:${attemptId}`)
        .digest();
    const b = Buffer.from(digest.subarray(0, 16));
    b[6] = (b[6] & 0x0f) | 0x50; // UUIDv5 version bits
    b[8] = (b[8] & 0x3f) | 0x80; // RFC 4122 variant
    const h = b.toString("hex");
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

const DEFAULT_PAGE_SIZE = 40;
const MAX_PAGE_SIZE = 100;
/** Per-entry content clip — keeps a page well inside one tool result. */
const ENTRY_CLIP = 2_000;

function createDistillerToolsUnscoped(opts: {
    catalog: SessionCatalog;
    blobStore: ArtifactStore;
}): Tool<any>[] {
    const { catalog, blobStore } = opts;

    const readTranscriptPage = defineTool("read_transcript_page", {
        description:
            "Regen-distiller ONLY: read one page of the archived transcript you were spawned to distill. "
            + "Call with the archive artifact id from your seed prompt and page=1, then keep incrementing "
            + "page until has_more is false. Other sessions: this tool always refuses.",
        parameters: {
            type: "object" as const,
            properties: {
                artifact: {
                    type: "string",
                    description: "Archive artifact id (transcript-e<E>-<attemptId>.jsonl) from the seed prompt.",
                },
                page: { type: "number", description: "1-based page number." },
                page_size: { type: "number", description: `Messages per page (default ${DEFAULT_PAGE_SIZE}, max ${MAX_PAGE_SIZE}).` },
            },
            required: ["artifact", "page"],
        },
        handler: async (
            params: { artifact: string; page: number; page_size?: number },
            context: any,
        ) => {
            const callerId = context?.durableSessionId;
            if (!callerId) return { error: "read_transcript_page: no session context" };
            let caller;
            try {
                caller = await catalog.getSession(callerId);
            } catch (err: any) {
                return { error: `read_transcript_page: ${err?.message || String(err)}` };
            }
            if (!caller || caller.serviceKind !== REGEN_DISTILLER_SERVICE_KIND || !caller.serviceOf) {
                return { error: "read_transcript_page is reserved for the regen-distiller service session." };
            }
            const artifact = String(params.artifact || "").trim();
            if (!ARCHIVE_NAME_RE.test(artifact)) {
                return { error: "read_transcript_page: artifact must be a transcript-e<E>-<attemptId>.jsonl archive id." };
            }
            const parts = ARCHIVE_PARTS_RE.exec(artifact);
            if (!parts || distillerSessionIdFor(caller.serviceOf, Number(parts[1]), parts[2]) !== callerId) {
                return { error: "read_transcript_page: that archive is not the assigned archive of this distiller session." };
            }
            const treeRefusal = await ownTreeRefusal(catalog, callerId, caller.serviceOf);
            if (treeRefusal) return { error: treeRefusal };
            const pageSize = Math.max(1, Math.min(MAX_PAGE_SIZE, Number(params.page_size) || DEFAULT_PAGE_SIZE));
            const page = Math.max(1, Math.floor(Number(params.page) || 1));
            let body: Buffer;
            try {
                const download = await blobStore.downloadArtifact(caller.serviceOf, artifact);
                body = download.body;
            } catch (err: any) {
                return { error: `read_transcript_page: archive not readable (${err?.message || String(err)})` };
            }
            const lines = body.toString("utf8").split("\n").filter((l) => l.trim());
            const totalPages = Math.max(1, Math.ceil(lines.length / pageSize));
            const start = (page - 1) * pageSize;
            const entries = lines.slice(start, start + pageSize).map((line) => {
                try {
                    const evt = JSON.parse(line);
                    // The archive writes `type`; `eventType` is the CMS row
                    // shape. Reading only the latter classified EVERY archived
                    // message as "system", erasing the user/assistant structure
                    // the selection strategy exists to preserve.
                    const eventType = evt.type ?? evt.eventType;
                    const role = eventType === "user.message"
                        ? "user"
                        : eventType === "assistant.message" ? "assistant" : "system";
                    const content = String(evt?.data?.content ?? "");
                    return {
                        seq: evt.seq,
                        role,
                        content: content.length > ENTRY_CLIP ? content.slice(0, ENTRY_CLIP) + "…" : content,
                    };
                } catch {
                    return { role: "unparseable", content: line.slice(0, 200) };
                }
            });
            return {
                page,
                total_pages: totalPages,
                total_messages: lines.length,
                has_more: page < totalPages,
                entries,
            };
        },
    });

    return [readTranscriptPage];
}

const OWN_TREE_REFUSAL = "read_transcript_page: the served session is not in this distiller's own session tree.";

/**
 * Null when the distiller may read its served session: no identity support, or neither session in an owner-bound tree,
 * or both in the same persisted tree. A lookup that fails or finds no row refuses when it matters.
 */
async function ownTreeRefusal(catalog: SessionCatalog, callerId: string, servedId: string): Promise<string | null> {
    const supported = typeof catalog.identitySchemaAvailable === "function"
        ? catalog.identitySchemaAvailable()
        : typeof catalog.getSessionIdentity === "function";
    if (!supported) return null;
    if (typeof catalog.getSessionIdentity !== "function") return OWN_TREE_REFUSAL;
    let caller: Awaited<ReturnType<NonNullable<SessionCatalog["getSessionIdentity"]>>>;
    let served: typeof caller;
    try {
        [caller, served] = await Promise.all([catalog.getSessionIdentity(callerId), catalog.getSessionIdentity(servedId)]);
    } catch {
        return OWN_TREE_REFUSAL;
    }
    const ownerBound = (identity: typeof caller): boolean => identity?.mode === "user";
    if (!ownerBound(caller) && !ownerBound(served)) return null;
    return caller && served && caller.rootSessionId && caller.rootSessionId === served.rootSessionId ? null : OWN_TREE_REFUSAL;
}

/** PilotSwarm built-ins: they run as the default identity, callable from it unless toolScopeOverrides says otherwise (identity-registry.ts). */
export function createDistillerTools(...args: Parameters<typeof createDistillerToolsUnscoped>): ReturnType<typeof createDistillerToolsUnscoped> {
    return declareBuiltinToolIdentities(createDistillerToolsUnscoped(...args));
}
