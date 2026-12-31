/**
 * Skills loader — reads SKILL.md files with YAML frontmatter from disk.
 *
 * Skill directory structure:
 *   skills/<name>/
 *     SKILL.md        — Required. YAML frontmatter (name, description) + markdown body.
 *     tools.json       — Optional. { "tools": ["tool_name_1", ...] }
 *
 * @module
 */

import fs from "node:fs";
import path from "node:path";

/**
 * Cut a one-line description at a word boundary, with an ellipsis, never
 * mid-word. Shared by the two skills indexes — the fleet-wide one in the base
 * prompt (worker.ts) and a session owner's private one (session-manager.ts) —
 * which sit in the same prompt and must look the same.
 */
export function clipDescription(text: string, max: number): string {
    if (text.length <= max) return text;
    const cut = text.slice(0, max - 1);
    const at = cut.lastIndexOf(" ");
    return `${(at > max / 2 ? cut.slice(0, at) : cut).replace(/[\s,;:—-]+$/, "")}…`;
}

/** The lines of a skills index that session-manager.ts adds to a prompt, sorted by name. */
export function skillsIndexLines(skills: readonly { readonly name: string; readonly description?: string }[]): string {
    return [...skills]
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((s) => {
            const description = clipDescription(String(s.description || "").replace(/\s+/g, " ").trim(), 240);
            return `- \`${s.name}\`${description ? ` — ${description}` : ""}`;
        })
        .join("\n");
}

// ─── Types ───────────────────────────────────────────────────────

export interface Skill {
    /** Skill name from YAML frontmatter (falls back to directory name). */
    name: string;
    /** Skill description from YAML frontmatter. */
    description: string;
    /** Markdown body (everything after the YAML frontmatter). */
    prompt: string;
    /** Tool names declared in tools.json (empty if no tools.json). */
    toolNames: string[];
    /** Absolute path to the skill directory. */
    dir: string;
    /** True when the skill directory holds files or subdirectories besides SKILL.md and tools.json. */
    hasSupportingFiles?: boolean;
}

// ─── Frontmatter Parser ─────────────────────────────────────────

/**
 * Parse YAML frontmatter from a SKILL.md file.
 * Expects `---` delimiters. Handles only simple `key: value` pairs.
 */
function parseFrontmatter(content: string): { meta: Record<string, string>; body: string } {
    const meta: Record<string, string> = {};

    if (!content.startsWith("---")) {
        return { meta, body: content };
    }

    const endIdx = content.indexOf("\n---", 3);
    if (endIdx === -1) {
        return { meta, body: content };
    }

    const body = content.slice(endIdx + 4).trimStart(); // skip closing "---\n"
    return { meta: frontmatterFields(content.slice(4, endIdx)), body }; // skip opening "---\n"
}

/** The `key: value` pairs of a frontmatter block. `topLevelOnly` leaves out the indented keys of a nested mapping. */
export function frontmatterFields(yamlBlock: string, { topLevelOnly = false } = {}): Record<string, string> {
    const meta: Record<string, string> = {};

    // Block scalars (`|` literal, `>` folded). Without this a
    // `description: |` frontmatter stores the literal "|" and silently drops
    // the indented lines underneath it — which is exactly what shipped: the
    // agent-manager package's skill listed its description as "|" in every
    // package listing and picker. Same class of bug as the one fixed in
    // agent-loader's parser; this second parser never got the fix.
    let blockKey: string | null = null;
    let blockStyle: "|" | ">" | null = null;
    let blockLines: string[] = [];

    const flushBlock = () => {
        if (!blockKey) return;
        // Dedent by the block's own indentation, so the stored value does not
        // carry the frontmatter's layout into every consumer.
        const indents = blockLines
            .filter((line) => line.trim())
            .map((line) => line.length - line.trimStart().length);
        const strip = indents.length ? Math.min(...indents) : 0;
        const dedented = blockLines.map((line) => line.slice(strip));
        meta[blockKey] = blockStyle === ">"
            ? dedented.map((line) => line.trim()).filter(Boolean).join(" ")
            : dedented.join("\n").replace(/\n+$/, "");
        blockKey = null;
        blockStyle = null;
        blockLines = [];
    };

    for (const line of yamlBlock.split("\n")) {
        if (blockKey && line.startsWith("#")) {
            // A comment at the start of a line ends the block. An indented # is text.
            flushBlock();
            continue;
        }
        if (blockKey) {
            // A new top-level key ends the block; anything else belongs to it.
            // Blank lines are kept — they are paragraph breaks in a literal
            // block, and dropping them would reflow the text.
            if (/^[A-Za-z_]/.test(line) && line.includes(":")) {
                flushBlock();
            } else {
                blockLines.push(line);
                continue;
            }
        }

        if (topLevelOnly && /^\s/.test(line)) continue;
        const colonIdx = line.indexOf(":");
        if (colonIdx === -1) continue;
        const key = line.slice(0, colonIdx).trim();
        let value = line.slice(colonIdx + 1).trim();
        if (!key) continue;

        if (/^[|>][+-]?$/.test(value)) {
            blockKey = key;
            blockStyle = value[0] as "|" | ">";
            blockLines = [];
            continue;
        }

        // Strip surrounding quotes
        if ((value.startsWith('"') && value.endsWith('"')) ||
            (value.startsWith("'") && value.endsWith("'"))) {
            value = value.slice(1, -1);
        }
        meta[key] = value;
    }
    flushBlock();
    return meta;
}

// ─── Loader ─────────────────────────────────────────────────────

/**
 * Load all skills from a directory. Each subdirectory containing a
 * SKILL.md file is treated as a skill.
 *
 * @param skillsDir - Path to the skills root directory.
 * @returns Array of loaded skills. Directories without SKILL.md are skipped.
 */
export function loadSkillsSync(skillsDir: string): Skill[] {
    const absDir = path.resolve(skillsDir);

    if (!fs.existsSync(absDir)) {
        return [];
    }

    const entries = fs.readdirSync(absDir, { withFileTypes: true })
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const skills: Skill[] = [];

    for (const entry of entries) {
        if (!entry.isDirectory()) continue;

        const skillDir = path.join(absDir, entry.name);
        const skillMdPath = path.join(skillDir, "SKILL.md");

        if (!fs.existsSync(skillMdPath)) continue;

        // A Windows checkout writes the file with CRLF line ends; a skill is the same text on every platform.
        const content = fs.readFileSync(skillMdPath, "utf-8").replace(/\r\n/g, "\n");
        const { meta, body } = parseFrontmatter(content);

        // Read optional tools.json
        let toolNames: string[] = [];
        const toolsJsonPath = path.join(skillDir, "tools.json");
        if (fs.existsSync(toolsJsonPath)) {
            try {
                const toolsData = JSON.parse(fs.readFileSync(toolsJsonPath, "utf-8"));
                if (Array.isArray(toolsData.tools)) {
                    toolNames = toolsData.tools;
                }
            } catch {
                // Skip malformed tools.json
            }
        }

        skills.push({
            name: meta.name || entry.name,
            description: meta.description || "",
            prompt: body,
            toolNames,
            dir: skillDir,
            hasSupportingFiles: skillDirHasSupportingFiles(skillDir),
        });
    }

    return skills;
}

export const WORKER_DISK_READ_TOOLS = [
    "view",
    "bash",
    "powershell",
    "grep",
    "rg",
    "glob",
    "str_replace_editor",
] as const;

export const SKILL_FOLDER_CAPABILITY_NOTICE =
    "Relative paths in this skill start at dir. "
    + "The folder can change when the package is updated or the session moves to another worker. "
    + "Call load_skill again for the current path; do not store it.";

export function formatSkillFolderNote(dir: string): string {
    return `(Skill folder: ${dir}. Relative paths in this skill start there. `
        + "The folder can change when the package is updated or the session moves to another worker. "
        + "Call load_skill again for the current path; do not store it.)";
}

export const SKILL_METADATA_FILES: ReadonlySet<string> = new Set(["SKILL.md", "tools.json"]);

export function skillDirHasSupportingFiles(skillDir: string): boolean {
    try {
        return fs.readdirSync(skillDir).some((name) => !SKILL_METADATA_FILES.has(name));
    } catch {
        return false;
    }
}

export function formatLoadSkillResult(
    skill: { name: string; description?: string; prompt: string; dir?: string; hasSupportingFiles?: boolean },
    options?: { includeSkillDir?: boolean },
): string {
    const base = `[SKILL: ${skill.name}]\n${skill.description ? `${skill.description}\n\n` : ""}${skill.prompt}`;
    if (
        options?.includeSkillDir !== false
        && skill.hasSupportingFiles !== false
        && typeof skill.dir === "string"
        && skill.dir.trim()
    ) {
        return `${base}\n\n${formatSkillFolderNote(skill.dir)}`;
    }
    return base;
}

export function sessionCanReadWorkerDisk(config?: {
    excludedTools?: readonly string[];
    availableTools?: readonly string[] | null;
    workflowToolLimit?: readonly string[] | null;
}): boolean {
    const excluded = config?.excludedTools;
    const allowlist = config?.availableTools !== undefined ? config.availableTools : config?.workflowToolLimit;
    const isExcluded = (tool: string): boolean => Boolean(
        excluded?.some((entry) => entry === "*" || entry === "builtin:*" || entry === tool || entry === `builtin:${tool}`),
    );
    const isAllowed = (tool: string): boolean => !Array.isArray(allowlist)
        || allowlist.some((entry) => entry === "*" || entry === "builtin:*" || entry === tool || entry === `builtin:${tool}`);
    return WORKER_DISK_READ_TOOLS.some((tool) => isAllowed(tool) && !isExcluded(tool));
}

export async function loadSkills(skillsDir: string): Promise<Skill[]> {
    return loadSkillsSync(skillsDir);
}

export function composeDeclaredSkillsPrompt(
    agentPrompt: string,
    declaredSkillNames: string[] | undefined,
    skills: Skill[],
    options?: { includeSkillDir?: boolean },
): { prompt: string; missing: string[] } {
    const byName = new Map(skills.map((skill) => [skill.name, skill]));
    const sections = [agentPrompt];
    const missing: string[] = [];
    const includeSkillDir = options?.includeSkillDir === true;
    for (const name of [...new Set(declaredSkillNames ?? [])]) {
        const skill = byName.get(name);
        if (!skill) {
            missing.push(name);
            continue;
        }
        const dir = includeSkillDir
            && skill.hasSupportingFiles !== false
            && typeof skill.dir === "string"
            && skill.dir.trim()
            ? path.resolve(skill.dir)
            : null;
        const body = dir ? `${skill.prompt}\n\n${formatSkillFolderNote(dir)}` : skill.prompt;
        sections.push(`[PRELOADED SKILL: ${name}]\n${body}`);
    }
    return { prompt: sections.filter(Boolean).join("\n\n"), missing };
}
