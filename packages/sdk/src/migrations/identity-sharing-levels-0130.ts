/**
 * Migration 0130 — sharing levels per identity, owner-bound identities included.
 *
 * identity_sharing records one of three levels for each stored identity name: 'private', 'read' or 'allowed'. The guards
 * on session_shares and sessions.visibility follow that level instead of refusing every owner-bound tree:
 * - private: no share and no shared visibility. An owner-bound tree whose identity is not recorded counts as private.
 * - read: read shares and shared_read only. A new session asked for shared_write is created shared_read.
 * - allowed: every share.
 * A new owner-bound root still starts private (0127). Public canvas links stay refused on every owner-bound tree (0127's
 * guard is unchanged). A process from before this migration records owner-bound identities as private: it only narrows.
 *
 * The group listings and placement show an owner-bound tree also to a person its owner shared it with, under the same level.
 * Those three functions are 0127's text (`logicalIdentitiesSql`) with that one condition added, and the guard on
 * session updates is 0127's text without its own refusal of a shared visibility, so they cannot drift.
 *
 * Both providers (postgres, horizondb) run it through CMS_MIGRATIONS.
 */
export function identitySharingLevelsMigration(schema: string, logicalIdentitiesSql: string): string {
    const s = `"${schema.replace(/"/g, '""')}"`;
    return `
ALTER TABLE ${s}.identity_sharing DROP CONSTRAINT identity_sharing_sharing_check;
ALTER TABLE ${s}.identity_sharing ADD CONSTRAINT identity_sharing_sharing_check CHECK (sharing IN ('allowed', 'read', 'private'));

-- The recorded level of a session's tree. NULL only for a session that does not exist.
CREATE FUNCTION ${s}.cms_identity_sharing_level(p_session_id TEXT)
RETURNS TEXT AS $$
    SELECT COALESCE(p.sharing, CASE WHEN x.identity_provider IS NOT NULL OR r.identity_provider IS NOT NULL THEN 'private' ELSE 'allowed' END)
      FROM ${s}.sessions x
      LEFT JOIN ${s}.sessions r ON r.session_id = x.root_session_id
      LEFT JOIN ${s}.identity_sharing p ON p.identity = COALESCE(r.identity, x.identity)
     WHERE x.session_id = p_session_id;
$$ LANGUAGE sql STABLE;

-- Whether a person reaches an owner-bound tree through its shared visibility or a grant that its identity's level honours.
CREATE FUNCTION ${s}.cms_identity_tree_shared_with(p_root_session_id TEXT, p_provider TEXT, p_subject TEXT)
RETURNS BOOLEAN AS $$
    SELECT COALESCE(${s}.cms_identity_sharing_level(p_root_session_id), 'private') <> 'private' AND EXISTS (
        SELECT 1 FROM ${s}.sessions r
         WHERE r.session_id = p_root_session_id AND r.deleted_at IS NULL AND r.identity_provider IS NOT NULL
           AND (r.visibility IN ('shared_read', 'shared_write') OR EXISTS (
                SELECT 1 FROM ${s}.session_shares sh
                  JOIN ${s}.users su ON su.user_id = sh.user_id
                 WHERE sh.session_id = r.session_id AND su.provider = BTRIM(p_provider) AND su.subject = BTRIM(p_subject))));
$$ LANGUAGE sql STABLE;

CREATE OR REPLACE FUNCTION ${s}.cms_identity_session_shares_guard()
RETURNS TRIGGER AS $$
DECLARE
    v_level TEXT := ${s}.cms_identity_sharing_level(NEW.session_id);
BEGIN
    IF v_level = 'private' OR (v_level = 'read' AND NEW.access IS DISTINCT FROM 'read') THEN
        RAISE EXCEPTION 'IDENTITY_SESSION_DENIED: the identity of session % does not allow this share', NEW.session_id
            USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.cms_identity_sharing_visibility_bu()
RETURNS TRIGGER AS $$
DECLARE
    v_level TEXT := ${s}.cms_identity_sharing_level(NEW.session_id);
BEGIN
    IF v_level = 'private' OR (v_level = 'read' AND NEW.visibility IS DISTINCT FROM 'shared_read') THEN
        RAISE EXCEPTION 'IDENTITY_SESSION_DENIED: the identity of session % does not allow this visibility', NEW.session_id
            USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- After cms_identity_sessions_bi (triggers fire in name order), which has set the identity and narrowed private trees.
CREATE FUNCTION ${s}.cms_identity_sessions_level_bi()
RETURNS TRIGGER AS $$
BEGIN
    IF EXISTS (SELECT 1 FROM ${s}.identity_sharing p WHERE p.identity = NEW.identity AND p.sharing = 'read') THEN
        NEW.visibility := 'shared_read';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER cms_identity_sessions_level_bi
    BEFORE INSERT ON ${s}.sessions
    FOR EACH ROW
    WHEN (NEW.visibility = 'shared_write')
    EXECUTE FUNCTION ${s}.cms_identity_sessions_level_bi();
${ownerBoundUpdateGuard(logicalIdentitiesSql, s)}${groupFunctions(logicalIdentitiesSql, s)}
-- Earlier builds of 0128 created this table; nothing reads it.
DROP TABLE IF EXISTS ${s}.identity_token_stop;
`;
}

/** 0127's guard on session updates without its refusal of a shared visibility: cms_identity_sharing_visibility_bu decides that. */
function ownerBoundUpdateGuard(source: string, s: string): string {
    const refusal = `        IF NEW.visibility IS DISTINCT FROM 'private' AND NEW.visibility IS DISTINCT FROM OLD.visibility THEN
            RAISE EXCEPTION 'IDENTITY_SESSION_IMMUTABLE: owner-bound session % cannot be shared', OLD.session_id
                USING ERRCODE = 'P0001';
        END IF;\n`;
    const text = functionText(source, `CREATE OR REPLACE FUNCTION ${s}.cms_identity_sessions_bu()`);
    if (text.split(refusal).length !== 2) throw new Error("migration 0130: the update guard of migration 0127 changed");
    return `\n${text.replace(refusal, "")}`;
}

function functionText(source: string, head: string): string {
    const from = source.indexOf(head), end = "$$ LANGUAGE plpgsql;\n";
    return from < 0 ? "" : source.slice(from, source.indexOf(end, from) + end.length);
}

/** 0127's viewer-scoped group functions, each with the shared owner-bound tree added to its owner-bound condition. */
function groupFunctions(source: string, s: string): string {
    const shared = (root: string, provider: string, subject: string) => `
            OR ${s}.cms_identity_tree_shared_with(${root}, ${provider}, ${subject})`;
    const edits: Array<[head: string, own: string, added: string]> = [
        [`CREATE OR REPLACE FUNCTION ${s}.cms_list_session_groups(\n    p_provider`,
            "            OR COALESCE(\n                sess.identity_provider = BTRIM(p_provider)",
            shared("COALESCE(sess.root_session_id, sess.session_id)", "p_provider", "p_subject")],
        [`CREATE OR REPLACE FUNCTION ${s}.cms_list_group_sessions(`,
            "               OR COALESCE(ix.identity_provider = BTRIM(p_placement_provider)",
            shared("COALESCE(ix.root_session_id, ix.session_id)", "p_placement_provider", "p_placement_subject")],
        [`CREATE OR REPLACE FUNCTION ${s}.cms_place_sessions_in_group(`,
            "                   ELSE COALESCE(\n                       r.identity_provider = BTRIM(p_provider)",
            `                   WHEN ${s}.cms_identity_tree_shared_with(r.session_id, p_provider, p_subject) THEN TRUE`],
    ];
    return edits.map(([head, own, added]) => {
        const text = functionText(source, head);
        if (text.split(own).length !== 2) throw new Error("migration 0130: a group function of migration 0127 changed");
        return `\n${text.replace(own, () => `${added.replace(/^\n/, "")}\n${own}`)}`;
    }).join("");
}
