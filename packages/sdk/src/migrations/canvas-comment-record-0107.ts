/**
 * Migration 0107: the canvas comment fields of the session canvas record.
 *
 * `session_canvases` (0045) gains three columns that every committed draw sets, after its event:
 *
 *   comments     false when the drawn page's manifest sets "comments": false; true otherwise
 *   cleared_rev  the revision of the latest draw that cleared the canvas (0 = never cleared)
 *   drawn_rev    the revision of the latest committed draw (0 = unknown; readers fall back to the event log)
 *
 * Canvas comment operations read them, so they never scan the event log for the opt-out or the clear. The draw
 * event carries `comments` and `clearedRev` too. No function, index or grant changes. Old workers do not read the
 * new columns, and the defaults keep their inserts valid.
 */
export function canvasCommentRecordMigration(schema: string): string {
    const s = `"${schema.replace(/"/g, '""')}"`;
    return `
ALTER TABLE ${s}.session_canvases ADD COLUMN IF NOT EXISTS comments BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE ${s}.session_canvases ADD COLUMN IF NOT EXISTS cleared_rev INTEGER NOT NULL DEFAULT 0;
ALTER TABLE ${s}.session_canvases ADD COLUMN IF NOT EXISTS drawn_rev INTEGER NOT NULL DEFAULT 0;
`;
}
