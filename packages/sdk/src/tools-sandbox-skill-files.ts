/**
 * The files of a skill (scripts, references) in a session with a sandbox.
 *
 * A skill's folder is on the Worker's disk, and the agent's file and shell tools
 * run in the sandbox. So `load_skill` copies the folder into the sandbox's
 * temporary folder, with the session's own shell tool: any provider can do it,
 * and the copy runs under the same rules as every other command of the agent.
 * Nothing is written into the person's workspace.
 *
 * The copy goes into a folder of its own, step by step. The last step compares
 * the complete tree with one checksum from the Worker, and only then gives the
 * folder its final name. A later load compares an existing copy in the same way:
 * when something changed there, it leaves that folder as it is and makes a new
 * one. A copy goes away with the sandbox's temporary folder.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { SKILL_METADATA_FILES } from "./skills.js";
import type { ToolsSandboxOs } from "./tools-sandbox.js";

/** The most files and bytes of one skill that are copied. */
export const MAX_SKILL_FILES = 500;
export const MAX_SKILL_BYTES = 2 * 1024 * 1024;
/**
 * The most base64 text in one command. Linux takes at most 128 KiB in one argument
 * of a program, and Windows 32,767 characters in a whole command line.
 */
const MAX_COMMAND_DATA: Readonly<Record<ToolsSandboxOs, number>> = { linux: 48 * 1024, windows: 16 * 1024 };
const FOLDER_LINE = /^PILOTSWARM_SKILL_FOLDER=(.+?)\r?$/m;

export interface SkillFile {
    /** Relative to the skill's folder, with "/". */
    readonly path: string;
    readonly content: Buffer;
    readonly executable: boolean;
}

/**
 * Every file of a skill's folder. Empty when the skill has only its own text and tool list.
 * An error never names the folder: the agent reads it, and the folder is on the Worker.
 */
export function readSkillFiles(dir: string): SkillFile[] {
    try {
        return readFolder(dir);
    } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code) throw new Error(`the folder of the skill cannot be read (${code})`);
        throw error;
    }
}

function readFolder(dir: string): SkillFile[] {
    const files: SkillFile[] = [];
    let bytes = 0;
    const walk = (relative: string) => {
        for (const entry of fs.readdirSync(path.join(dir, relative), { withFileTypes: true })) {
            const name = relative ? `${relative}/${entry.name}` : entry.name;
            // The checksum tools print such a name in another form, and Windows has no such names.
            if (/[\u0000-\u001f\u007f\\]/.test(entry.name)) throw new Error(`${JSON.stringify(name)} is not a file name that can be copied`);
            if (entry.isDirectory()) { walk(name); continue; }
            if (!entry.isFile()) throw new Error(`${name} is not a plain file`);
            const full = path.join(dir, name);
            const stat = fs.statSync(full);
            bytes += stat.size;
            if (files.length >= MAX_SKILL_FILES) throw new Error(`the skill has more than ${MAX_SKILL_FILES} files`);
            if (bytes > MAX_SKILL_BYTES) throw new Error(`the files of the skill are larger than ${MAX_SKILL_BYTES / (1024 * 1024)} MB`);
            files.push({ path: name, content: fs.readFileSync(full), executable: (stat.mode & 0o111) !== 0 });
        }
    };
    walk("");
    files.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
    return files.some((file) => !SKILL_METADATA_FILES.has(file.path)) ? files : [];
}

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

/**
 * One checksum of the complete tree: every name, every content and, on Linux, what can run. The commands below build
 * the same text in the sandbox. Windows sorts names by UTF-16 units and has no mark for what can run.
 */
function treeChecksum(files: readonly SkillFile[], os: ToolsSandboxOs): string {
    const sorted = os === "windows" ? [...files].sort((a, b) => (a.path < b.path ? -1 : 1)) : files;
    const contents = sorted.map((file) => `${sha256(file.content)}  ./${file.path}\n`);
    const executables = os === "windows" ? [] : files.filter((file) => file.executable).map((file) => `./${file.path}\n`);
    return sha256([...contents, ...executables].join(""));
}

/** The folder name of a copy: the skill's name for people, and a hash of what is in it. */
function skillFolderName(skillName: string, checksum: string): string {
    const readable = skillName.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "skill";
    return `${readable}-${checksum.slice(0, 16)}`;
}

interface ShellText {
    /** Sets the names of the folders and defines how to compare a copy and how to find a good one. */
    readonly start: string;
    /** Prints the folder of a good copy, when there is one. */
    readonly look: string;
    /** Begins the new folder, or checks that the steps before this one are still there. */
    readonly begin: string;
    readonly goOn: string;
    /** Compares the new folder, gives it its final name and prints it. */
    readonly finish: string;
    write(file: string, base64: string): string;
    markExecutable(file: string): string;
    wrap(lines: readonly string[], done: string): string;
}

function linuxShell(folder: string, checksum: string, token: string): ShellText {
    const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
    const target = (file: string) => `"$part"/${quote(file)}`;
    return {
        start: [
            `root="\${TMPDIR:-/tmp}/pilotswarm-skills"; base="$root"/${quote(folder)}; part="$root"/.part-${token}`,
            // The last find prints links and devices: a tree with one of them is never equal.
            `tree() { (cd -- "$1" && { find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum; find . -type f -perm -100 | LC_ALL=C sort; `
                + `find . ! -type f ! -type d; } | sha256sum | cut -c 1-64); }`,
            `same() { [ -d "$1" ] && [ ! -L "$1" ] && [ "$(tree "$1")" = ${checksum} ]; }`,
            `look() { for copy in "$base" "$base"-*; do if same "$copy"; then echo "PILOTSWARM_SKILL_FOLDER=$copy"; return 0; fi; done; return 1; }`,
        ].join("\n"),
        look: `look || true`,
        begin: `rm -rf -- "$part"; mkdir -p -- "$part"`,
        goOn: `[ -d "$part" ] || { echo "the files of the steps before are gone"; exit 1; }`,
        finish: [
            `same "$part" || { echo "the copy is not equal to the skill"; exit 1; }`,
            `if ! look; then`,
            // -T: never move into a folder that is there. That is a copy that somebody changed, or one of another load.
            `mv -T -- "$part" "$base" 2>/dev/null || look >/dev/null || mv -T -- "$part" "$base"-${token}`,
            `look; fi`,
            `rm -rf -- "$part"`,
        ].join("\n"),
        write: (file, base64) => `mkdir -p -- "$(dirname -- ${target(file)})"\n`
            + (base64 ? `base64 -d >> ${target(file)} <<'PILOTSWARM_DATA'\n${base64}\nPILOTSWARM_DATA` : `: >> ${target(file)}`),
        markExecutable: (file) => `chmod +x -- ${target(file)}`,
        wrap: (lines, done) => `(\nset -e\ntrap '[ $? -eq 0 ] || rm -rf -- "$part"' EXIT\n${lines.join("\n")}\necho "${done}"\n)`,
    };
}

function windowsShell(folder: string, checksum: string, token: string): ShellText {
    const quote = (value: string) => `'${value.replace(/'/g, "''")}'`;
    return {
        start: [
            `$root = [IO.Path]::Combine([IO.Path]::GetTempPath(), 'pilotswarm-skills'); $base = [IO.Path]::Combine($root, ${quote(folder)}); $part = [IO.Path]::Combine($root, '.part-${token}')`,
            "$sha = [Security.Cryptography.SHA256]::Create()",
            "function Hex($bytes) { [BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-', '').ToLower() }",
            "function IsLink($item) { [bool]($item.Attributes -band [IO.FileAttributes]::ReparsePoint) }",
            "function Tree($dir) {",
            "  $top = Get-Item -LiteralPath $dir -Force; if (IsLink $top) { return 'link' }",
            "  $names = New-Object 'Collections.Generic.List[string]'; $skip = $top.FullName.TrimEnd('\\', '/').Length + 1",
            "  foreach ($item in @(Get-ChildItem -LiteralPath $dir -Recurse -Force)) {",
            "    if (IsLink $item) { return 'link' }",
            "    if (-not $item.PSIsContainer) { $names.Add($item.FullName.Substring($skip).Replace('\\', '/')) }",
            "  }",
            "  $names.Sort([StringComparer]::Ordinal)",
            "  $text = ''; foreach ($name in $names) { $text += (Hex ([IO.File]::ReadAllBytes([IO.Path]::Combine($dir, $name)))) + '  ./' + $name + \"`n\" }",
            "  Hex ([Text.Encoding]::UTF8.GetBytes($text))",
            "}",
            `function Same($dir) { (Test-Path -LiteralPath $dir -PathType Container) -and ((Tree $dir) -eq '${checksum}') }`,
            "function Look { if (Test-Path -LiteralPath $root) { foreach ($copy in @(Get-ChildItem -LiteralPath $root -Force | Sort-Object Name)) {",
            `  if (($copy.Name -eq ${quote(folder)} -or $copy.Name.StartsWith(${quote(`${folder}-`)})) -and (Same $copy.FullName)) { return $copy.FullName } } } }`,
        ].join("\n"),
        look: `$found = Look; if ($found) { "PILOTSWARM_SKILL_FOLDER=$found" }`,
        begin: "if (Test-Path -LiteralPath $part) { Remove-Item -LiteralPath $part -Recurse -Force }; [void][IO.Directory]::CreateDirectory($part)",
        goOn: "if (-not (Test-Path -LiteralPath $part)) { throw 'the files of the steps before are gone' }",
        finish: [
            "if (-not (Same $part)) { throw 'the copy is not equal to the skill' }",
            `if (-not (Look)) { try { [IO.Directory]::Move($part, $base) } catch { if (-not (Look)) { [IO.Directory]::Move($part, "$base-${token}") } } }`,
            `$found = Look; if ($found) { "PILOTSWARM_SKILL_FOLDER=$found" }`,
            "if (Test-Path -LiteralPath $part) { Remove-Item -LiteralPath $part -Recurse -Force }",
        ].join("\n"),
        write: (file, base64) => `$file = [IO.Path]::Combine($part, ${quote(file)}); `
            + "[void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($file)); "
            + `$data = [Convert]::FromBase64String('${base64}'); $stream = [IO.File]::Open($file, 'Append'); `
            + "try { $stream.Write($data, 0, $data.Length) } finally { $stream.Close() }",
        markExecutable: () => "",
        wrap: (lines, done) => `& {\n$ErrorActionPreference = 'Stop'\ntry {\n${lines.join("\n")}\n"${done}"\n} catch {\n`
            + `if ($part -and (Test-Path -LiteralPath $part)) { Remove-Item -LiteralPath $part -Recurse -Force -ErrorAction SilentlyContinue }\nthrow\n}\n}`,
    };
}

/** The line that a step prints when every command in it succeeded. */
const doneLine = (step: number) => `PILOTSWARM_SKILL_STEP=${step}`;

/** At least one piece. Each has a multiple of three bytes, so it is base64 text of its own. */
function base64Pieces(content: Buffer, limit: number): string[] {
    const size = Math.floor(limit / 4) * 3;
    return Array.from({ length: Math.max(1, Math.ceil(content.length / size)) }, (_, i) => content.subarray(i * size, (i + 1) * size).toString("base64"));
}

/** Runs one step, and throws when its output does not have the line that the command prints last. */
async function runStep(run: (command: string) => Promise<string>, commands: readonly string[], step: number, done: string): Promise<string> {
    const output = await run(commands[step]);
    if (output.split(/\r?\n/).includes(done)) return output;
    throw new Error(`step ${step + 1} of ${commands.length} of the copy failed: ${output.trim().slice(-300) || "no output"}`);
}

/** The commands that look for a good copy and, when there is none, write one. Command n ends with `doneLine(n)`. */
export function skillCopyCommands(
    skillName: string,
    files: readonly SkillFile[],
    os: ToolsSandboxOs,
    callKey: string,
): readonly string[] {
    const checksum = treeChecksum(files, os);
    const shell = (os === "windows" ? windowsShell : linuxShell)(skillFolderName(skillName, checksum), checksum, sha256(callKey).slice(0, 12));
    const limit = MAX_COMMAND_DATA[os];
    const batches: string[][] = [[shell.begin]];
    let room = limit;
    const add = (line: string, size: number) => {
        if (size > room && batches.at(-1)!.length > 1) {
            batches.push([shell.goOn]);
            room = limit;
        }
        batches.at(-1)!.push(line);
        room -= size;
    };
    for (const file of files) {
        for (const piece of base64Pieces(file.content, limit)) {
            const line = shell.write(file.path, piece);
            add(line, line.length);
        }
        const mark = file.executable ? shell.markExecutable(file.path) : "";
        if (mark) add(mark, mark.length);
    }
    batches.at(-1)!.push(shell.finish);
    return [[shell.look], ...batches].map((lines, step) => shell.wrap([shell.start, ...lines], doneLine(step)));
}

/**
 * Copies a skill's folder into the sandbox and answers its path there, or null when the skill has no files. `run` runs
 * one command with the session's shell tool in the sandbox and answers its output; it is null when the session has no
 * shell tool. A step counts only when its output has the line that the command prints last. `callKey` names the call:
 * the same call always makes the same commands.
 */
export async function copySkillFilesToSandbox(input: {
    readonly skillName: string;
    readonly dir: string;
    readonly os: ToolsSandboxOs;
    readonly callKey: string;
    readonly run: ((command: string) => Promise<string>) | null;
}): Promise<{ readonly copiedTo: string } | { readonly noShell: true } | null> {
    const files = readSkillFiles(input.dir);
    if (files.length === 0) return null;
    if (!input.run) return { noShell: true };
    const commands = skillCopyCommands(input.skillName, files, input.os, input.callKey);
    for (const step of commands.keys()) {
        const folder = FOLDER_LINE.exec(await runStep(input.run, commands, step, doneLine(step)))?.[1];
        if (folder) return { copiedTo: folder };
    }
    throw new Error("the sandbox did not confirm the copy");
}

/** The most that one file can have that is written into a sandbox: each command carries only a small piece. */
export const MAX_FILE_INTO_SANDBOX_BYTES = MAX_SKILL_BYTES;

/**
 * Writes one file into a Linux sandbox, in steps as above. The pieces go into a private folder in the temporary folder of the
 * sandbox. Only the last command touches the folder of the target: the new content takes the place of the old one in one step.
 * The target keeps its mode, and missing folders above it are made. A link in the place of the target is refused. Links in the
 * folders above it are followed: the shell has the rights of the agent, so the caller decides which paths are allowed.
 */
export async function writeFileToSandbox(input: {
    /** The complete path in the sandbox. */
    readonly path: string;
    readonly content: Buffer;
    readonly os: ToolsSandboxOs;
    readonly callKey: string;
    readonly run: (command: string) => Promise<string>;
}): Promise<void> {
    if (input.os !== "linux") throw new Error("a file can only be written into a Linux sandbox");
    if (!/^\/[^\0]*[^/\0]$/.test(input.path)) throw new Error("the path of the file must be a complete path, and must not end with /");
    if (input.content.length > MAX_FILE_INTO_SANDBOX_BYTES) throw new Error(`the file is larger than ${MAX_FILE_INTO_SANDBOX_BYTES / (1024 * 1024)} MB, and a larger one cannot be written into a sandbox`);
    const owner = sha256(input.callKey);
    const token = owner.slice(0, 12);
    const checksum = sha256(input.content);
    const shell = linuxShell("", checksum, token);
    // With the token: a path can have any line in it, and an error of the shell prints the path.
    const said = (what: number | string) => `PILOTSWARM_FILE_STEP=${token}-${what}`;
    const start = [
        `target='${input.path.replace(/'/g, `'\\''`)}'; part="\${TMPDIR:-/tmp}"/.pilotswarm-file-${token}`,
        // Only the folder of this call is ever used or removed.
        `own() { [ -d "$part" ] && [ ! -L "$part" ] && [ "$(cat -- "$part"/owner 2>/dev/null)" = ${owner} ]; }`,
        `clean() { if own; then [ ! -s "$part"/new ] || rm -f -- "$(cat -- "$part"/new)"; rm -rf -- "$part"; fi; }`,
        `trap '[ $? -eq 0 ] || { clean; echo "${said("failed")}"; }' EXIT`,
        `check() { if [ -L "$target" ] || { [ -e "$target" ] && [ ! -f "$target" ]; }; then echo "the path is a link or a folder, and only a plain file can be replaced"; exit 1; fi; }`,
    ].join("\n");
    const begin = [
        `check`,
        `if [ -e "$part" ] || [ -L "$part" ]; then own || { echo "something else has the name $part"; exit 1; }; rm -rf -- "$part"; fi`,
        `mkdir -m 700 -- "$part"`,
        `echo ${owner} > "$part"/owner`,
    ].join("\n");
    const finish = [
        `check`,
        `mkdir -p -- "\${target%/*}/"`,
        `mode=$(if [ -e "$target" ]; then stat -c %a -- "$target"; else printf %o $((0666 & ~$(umask))); fi)`,
        `new=$(mktemp -- "\${target%/*}/.part-XXXXXXXXXX")`,
        `echo "$new" > "$part"/new`,
        `cat "$part"/file > "$new"`,
        `[ "$(sha256sum < "$new" | cut -c 1-64)" = ${checksum} ] || { echo "the copy is not equal to the file"; exit 1; }`,
        `chmod "$mode" "$new"`,
        `mv -fT -- "$new" "$target"`,
        `rm -rf -- "$part" || true`,
    ].join("\n");
    const pieces = base64Pieces(input.content, MAX_COMMAND_DATA.linux);
    const commands = pieces.map((piece, step) => shell.wrap([
        start,
        step === 0 ? begin : `own || { echo "the files of the steps before are gone"; exit 1; }`,
        shell.write("file", piece),
        ...(step === pieces.length - 1 ? [finish] : []),
    ], said(step)));
    for (const step of commands.keys()) {
        let output = "";
        try {
            await runStep(async (command) => { output = await input.run(command); return output; }, commands, step, said(step));
        } catch (error) {
            const isWritten = `if [ -f "$target" ] && [ ! -L "$target" ] && [ "$(sha256sum < "$target" | cut -c 1-64)" = ${checksum} ]; then echo "${said("written")}"; fi`;
            const now = (await input.run(shell.wrap([start, "clean", isWritten], said("clean"))).catch(() => "")).split(/\r?\n/);
            // Before the last step the target is as it was, and a step that failed says so itself.
            if (step < commands.length - 1 || output.split(/\r?\n/).includes(said("failed"))) throw error;
            // Only the answer of the last step was lost.
            if (now.includes(said("written"))) return;
            throw new Error("the answer of the last step was lost, so nobody knows if the file was written. Look at it before you try again");
        }
    }
}

/** What the agent is told about the files of a skill that it loaded. */
export function formatSandboxSkillNote(
    result: { readonly copiedTo: string } | { readonly inWorkspace: string } | { readonly noShell: true } | { readonly problem: string },
): string {
    if ("copiedTo" in result) {
        return `(The files of this skill are in the sandbox, in ${result.copiedTo}. Relative paths in this skill start there. `
            + "This folder is a copy and goes away when the sandbox stops; then call load_skill again.)";
    }
    if ("noShell" in result) {
        return "(This skill has files of its own. They are not in the sandbox, because you have no shell tool here to use them with. "
            + "Do not guess what they contain.)";
    }
    if ("inWorkspace" in result) return `(Skill folder: ${result.inWorkspace}. Relative paths in this skill start there.)`;
    return `(This skill has files of its own, and they are not in the sandbox: ${result.problem}. `
        + "Do not guess what they contain. Call load_skill again to try once more.)";
}
