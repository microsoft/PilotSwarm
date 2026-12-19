/**
 * Migration 0117 — sharing per session identity.
 *
 * 0112's share and public canvas-link guards refuse only owner-bound trees (identity_mode = 'user'). Each registered
 * identity now carries its own sharing policy (registerIdentity policy.sharing, "allowed" | "private"), so the guards
 * follow it:
 *
 * - identity_sharing: one row per stored identity name (registered ids and pinned legacy sentinels) with its current
 *   policy. Each worker, portal and MCP server writes the whole set from its sealed registry at startup
 *   (PgSessionCatalog.recordIdentitySharing). A name without a row keeps the owner-bound rule alone.
 * - cms_is_identity_session(): also true for a session whose tree runs under a 'private' identity name. The share
 *   guard (session_shares) and the canvas-link guard (canvas_share_links) call it, so neither table takes a new row
 *   for such a tree, from any writer.
 * - cms_identity_sharing_visibility_bu: a visibility change away from 'private' on such a tree is refused.
 *
 * Existing grants are kept (the owner may revoke them); the catalog's access snapshot and visible-id filter do not
 * apply them while the identity is private, and apply them again if the identity is allowed later. Owner and
 * same-tree access are unchanged. 0112 and 0116 are not edited. Idempotent.
 */
export function identitySharingMigration(schema: string): string {
    const s = `"${schema.replace(/"/g, '""')}"`;
    return `
CREATE TABLE IF NOT EXISTS ${s}.identity_sharing (
    identity   TEXT PRIMARY KEY,
    sharing    TEXT NOT NULL CHECK (sharing IN ('allowed', 'private')),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION ${s}.cms_is_identity_session(p_session_id TEXT)
RETURNS BOOLEAN AS $$
    SELECT EXISTS (
        SELECT 1 FROM ${s}.sessions x
        LEFT JOIN ${s}.sessions r ON r.session_id = x.root_session_id
        WHERE x.session_id = p_session_id
          AND (x.identity_mode = 'user' OR r.identity_mode = 'user'
               OR EXISTS (SELECT 1 FROM ${s}.identity_sharing p
                           WHERE p.identity = COALESCE(r.identity, x.identity) AND p.sharing = 'private'))
    );
$$ LANGUAGE sql STABLE;

CREATE OR REPLACE FUNCTION ${s}.cms_identity_sharing_visibility_bu()
RETURNS TRIGGER AS $$
BEGIN
    IF ${s}.cms_is_identity_session(NEW.session_id) THEN
        RAISE EXCEPTION 'IDENTITY_SESSION_DENIED: session % runs under an identity that cannot be shared', NEW.session_id
            USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS cms_identity_sharing_visibility_bu ON ${s}.sessions;
CREATE TRIGGER cms_identity_sharing_visibility_bu
    BEFORE UPDATE OF visibility ON ${s}.sessions
    FOR EACH ROW
    WHEN (NEW.visibility IS DISTINCT FROM 'private' AND NEW.visibility IS DISTINCT FROM OLD.visibility)
    EXECUTE FUNCTION ${s}.cms_identity_sharing_visibility_bu();
`;
}
