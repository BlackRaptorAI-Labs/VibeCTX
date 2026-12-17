import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

/** Redact local filesystem locations before they are included in a warning. */
export function redactPathsForWarning(message: string, cacheFolder: string, homeFolder = homedir()): string {
  return redactFolders(message, [cacheFolder], homeFolder);
}

function redactFolders(message: string, cacheFolders: string[], homeFolder: string): string {
  const replacements = [
    ...cacheFolders.map((path) => ({ path, label: "[cache]" })),
    { path: homeFolder, label: "~" },
  ]
    .filter(({ path }) => isAbsolute(path) && path !== "/")
    .sort((a, b) => b.path.length - a.path.length);

  return message.split(/(https?:\/\/[^\s"'<>]+)/gi).map((part, index) =>
    index % 2 === 1 ? part : replacements.reduce((text, { path, label }) => replaceFolder(text, path, label), part),
  ).join("");
}

/** Match a whole path component, so a sibling with the same prefix keeps its name. */
function replaceFolder(text: string, path: string, label: string): string {
  const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const folder = new RegExp(`(^|[\\s"'(<>=:,;])${escaped}(?=$|/|[\\s"'<>),;])`, "g");
  return text.replace(folder, (_match, before: string) => before + label);
}

/** The cache folder as configured and as pinned to its real spelling (a symlinked ancestor such
 *  as macOS `/var` is resolved when the root is pinned), so either spelling in a message is
 *  redacted. An empty `VIBECTX_CACHE_DIR` means the default, as in `cacheRoot()`. */
function cacheFolders(env: NodeJS.ProcessEnv, home: string): string[] {
  const configured = env.VIBECTX_CACHE_DIR;
  const folder = configured !== undefined && configured.length > 0 ? configured : join(home, ".vibectx");
  const folders = new Set([folder]);
  try { folders.add(realpathSync(folder)); } catch { /* not created yet */ }
  return [...folders];
}

/** Only a real terminal receives the literal repair path; any other sink gets the
 *  configuration-variable form, so stderr kept by an MCP host never holds the real folder. */
const VERBATIM_LINE = /^chmod 700 '/;
export function cachePermissionRepair(folder: string, isTTY = process.stderr.isTTY === true): string {
  return isTTY
    ? `chmod 700 '${folder.replace(/'/g, "'\\''")}'`
    : 'chmod 700 "$VIBECTX_CACHE_DIR"\n' +
      "Use the folder set as VIBECTX_CACHE_DIR in your VibeCTX or MCP config, shown above as [cache].";
}
/** Remembered warnings are bounded; past the bound a warning is still written, just not remembered. */
const MAX_REMEMBERED_WARNINGS = 1024;
const writtenWarnings = new Set<string>();

/**
 * The stderr sink for best-effort warnings. The cache folder is shown as `[cache]`
 * and the home folder as `~` (MCP hosts may keep stderr), and an identical warning is written
 * once per process. A `chmod 700 '…'` repair line is kept verbatim only on a real terminal.
 * Non-terminal sinks receive the configuration-variable repair form. Like the
 * `process.stderr.write` defaults it replaces, a throwing stream is left to the caller.
 */
export function writeStderrWarning(message: string, env: NodeJS.ProcessEnv = process.env, isTTY = process.stderr.isTTY === true): void {
  const home = homedir();
  const folders = cacheFolders(env, home);
  const text = message.replace(/\n+$/, "").split("\n")
    .map((line) => VERBATIM_LINE.test(line)
      ? (isTTY ? line : cachePermissionRepair("", false))
      : redactFolders(line, folders, home))
    .join("\n");
  if (writtenWarnings.has(text)) return;
  if (writtenWarnings.size < MAX_REMEMBERED_WARNINGS) writtenWarnings.add(text);
  process.stderr.write(`${text}\n`);
}

/** Test seam: forget which warnings this process has written. */
export function resetStderrWarnings(): void {
  writtenWarnings.clear();
}
