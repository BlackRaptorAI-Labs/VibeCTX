import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { lstatSync, opendirSync, realpathSync, type Dirent } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep, parse } from "node:path";
import { fromMarkdown } from "mdast-util-from-markdown";
import { compileLocalGlob } from "./local-glob.js";
export { localGlob } from "./local-glob.js";
import type { LibraryEntry } from "./registry.js";
import { checkPath } from "./project-deps.js";
import { cacheRoot, ensureCacheRoot, readBoundedRegularFile } from "./cache.js";
import { writeAtomic } from "./atomic-store.js";
import { cleanDocumentText, clipText } from "./text.js";
import { assembleSnippetsDetailed, fitRetrievedText, fitRetrievedTextDetailed, rankSplitSections, rankSplitSnippets, renderSection, splitSections, type SplitSection } from "./retrieval.js";

export interface LocalMetadata {
  version?: string;
  status?: string;
  type?: string;
  owner?: string;
  lastReviewed?: string;
}
export interface LocalCitation {
  file: string;
  heading: string;
  startLine: number;
  endLine: number;
  commit: string | null;
  mtime: string;
  metadata: LocalMetadata;
}
export interface LocalSection extends SplitSection { local: LocalCitation }
export interface LocalDocument {
  file: string;
  mtime: string;
  hash: string;
  metadata: LocalMetadata;
  sections: LocalSection[];
}
export interface LocalSnapshot {
  commit: string | null;
  revision: string;
  documents: LocalDocument[];
  sections: LocalSection[];
  listed: LocalDocument[];
  notes: string[];
  /** Refuses snapshots whose files, directories, ancestors or HEAD have changed. */
  validate(): void;
}
export const LOCAL_FILE_MAX_BYTES = 4 * 1024 * 1024;
export const LOCAL_TOTAL_MAX_BYTES = 32 * 1024 * 1024;
export const LOCAL_MAX_FILES = 5000;
export const LOCAL_MAX_LINES = 100_000;
export const LOCAL_MAX_SECTIONS = 10_000;
export const LOCAL_INDEX_MAX_BYTES = 256 * 1024;
export const LOCAL_CACHE_MAX_BYTES = 4 * 1024 * 1024;

function identity(path: string): string {
  const s = lstatSync(path);
  return [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs, s.mode].join(":");
}

/** Inspect the entire configured path, including ancestors above the source root. */
function rootIdentity(root: string): string {
  let path = parse(root).root;
  const identities: string[] = [];
  for (const component of relative(path, root).split(sep).filter(Boolean)) {
    if (secret(component)) throw new Error("Local source ancestor matches a hidden or secret pattern.");
    path = join(path, component);
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) {
      // macOS ships these root-owned aliases. No project-controlled alias is accepted.
      const systemAlias = process.platform === "darwin" && stat.uid === 0
        && ["/tmp", "/var", "/etc"].includes(path) && realpathSync(path) === "/private" + path;
      if (!systemAlias) throw new Error("Local source must be a real directory; ancestors must not be symlinks.");
    } else if (!stat.isDirectory()) throw new Error("Local source must be a real directory.");
    // Parent directory timestamps can change for unrelated siblings; pin identity only.
    identities.push(`${path}:${stat.dev}:${stat.ino}:${stat.mode}:${realpathSync(path)}`);
  }
  return identities.join("\n");
}

function indexTargets(content: string): string[] {
  if (Buffer.byteLength(content) > LOCAL_INDEX_MAX_BYTES) throw new Error("Local index exceeds 256 KiB.");
  const tree = fromMarkdown(content);
  type Node = { type: string; children?: Node[]; identifier?: string; url?: string };
  const nodes: Node[] = [];
  const pending: Node[] = [tree];
  while (pending.length) {
    const node = pending.pop()!;
    if (nodes.length >= 20_000) throw new Error("Local index exceeds the Markdown node limit.");
    nodes.push(node);
    if (node.children) for (let i = node.children.length - 1; i >= 0; i--) pending.push(node.children[i]!);
  }
  const definitions = new Map<string, string>();
  for (const node of nodes) if (node.type === "definition" && node.identifier && node.url && !definitions.has(node.identifier.toLowerCase())) definitions.set(node.identifier.toLowerCase(), node.url);
  return nodes.flatMap((node) => node.type === "link" && node.url ? [node.url]
    : node.type === "linkReference" && node.identifier && definitions.has(node.identifier.toLowerCase()) ? [definitions.get(node.identifier.toLowerCase())!] : []);
}
const hash = (text: string): string => createHash("sha256").update(text).digest("hex");
const posix = (path: string): string => path.split(sep).join("/");
const inside = (root: string, file: string): boolean => {
  const rel = relative(root, file);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};

/** Hard exclusions apply even to explicitly included files and index links. */
function secret(name: string): boolean {
  return name.startsWith(".") || /^(?:secrets?|credentials?|keys?|certs?|certificates?)(?:[._-]|$)/i.test(name)
    || /^(?:id_(?:rsa|dsa|ecdsa|ed25519)|authorized_keys|known_hosts)(?:[._-]|$)/i.test(name)
    || /(?:private[._-]?key|\.(?:key|pem|crt|cer|p12|pfx|der|jks|keystore)$)/i.test(name);
}

/** A bounded single-line scalar; comment handling applies only to YAML frontmatter. */
function headerScalar(raw: string, frontmatter: boolean): string {
  let value = raw.trim();
  if (frontmatter) {
    const quote = value[0];
    if (quote === '"' || quote === "'") {
      // Support a single quoted scalar, not YAML collections/tags/multiline syntax.
      // A hash inside its quotes is data; only a trailing whitespace-separated hash
      // starts a comment. Scanning is linear and bounded by the selected file limit.
      for (let i = 1; i < value.length; i++) {
        if (quote === '"' && value[i] === "\\") { i++; continue; }
        if (value[i] !== quote) continue;
        if (quote === "'" && value[i + 1] === "'") { i++; continue; }
        const tail = value.slice(i + 1);
        if (tail.trim() && !/^\s+#/.test(tail)) break;
        const scalar = value.slice(0, i + 1);
        if (quote === '"') {
          try { value = JSON.parse(scalar) as string; }
          catch { value = scalar.slice(1, -1); }
        } else value = scalar.slice(1, -1).replace(/''/g, "'");
        return clipText(value.trim(), 200);
      }
    } else {
      const comment = value.search(/(?:^|\s)#/);
      if (comment !== -1) value = value.slice(0, comment).trim();
    }
  }
  return clipText(value.replace(/^(?:['"`]|\*\*)|(?:['"`]|\*\*)$/g, "").trim(), 200);
}

/** Only the opening header is metadata; examples and fenced bodies cannot override it. */
export function parseLocalMetadata(content: string): LocalMetadata {
  const result: LocalMetadata = {};
  const fields: Record<string, keyof LocalMetadata> = { version: "version", status: "status", type: "type", owner: "owner", "last reviewed": "lastReviewed", last_reviewed: "lastReviewed" };
  const lines = content.replace(/^\uFEFF/, "").split(/\r?\n/).slice(0, 80);
  let frontmatter = false;
  for (const [i, raw] of lines.entries()) {
    const line = raw.trim();
    if (line === "---") {
      if (i === 0) { frontmatter = true; continue; }
      if (frontmatter) break;
    }
    if (/^#{2,}\s|^```|^~~~/u.test(line)) break;
    // YAML, plain fields, **Version:** x, **Version**: x, and header tables.
    const match = /^(?:[-*]\s+|>\s*)?(?:\|\s*)?(?:\*\*)?(Version|Status|Type|Owner|Last reviewed|last_reviewed)(?:\*\*)?\s*(?::(?:\*\*)?|\|)\s*(.*?)\s*\|?$/i.exec(line);
    if (match) {
      const key = fields[match[1]!.toLowerCase()]!;
      if (result[key] === undefined) result[key] = headerScalar(match[2]!, frontmatter);
    } else if (line && !frontmatter && !/^#\s|^<!--|^-->|^[\s|:-]+$|^\|\s*(?:field|property|metadata)\s*\|\s*value\s*\|?$/i.test(line)) {
      break;
    }
  }
  return result;
}

function gitHead(root: string): string | null {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_COMMON_DIR"]) delete (env as NodeJS.ProcessEnv)[key];
  try {
    const value = execFileSync("git", ["-C", root, "rev-parse", "--verify", "HEAD"], { env, encoding: "utf8", timeout: 2000, maxBuffer: 4096, stdio: ["ignore", "pipe", "ignore"] }).trim();
    return /^[a-f0-9]{40,64}$/.test(value) ? value : null;
  } catch { return null; }
}

/** Always reads live bytes. A derived cache is written, but never used as document content. */
export function readLocalLibrary(entry: LibraryEntry, currentOnly = false, options: { cache?: boolean } = {}): LocalSnapshot {
  if (entry.type !== "local" || !entry.path) throw new Error("Local source requires a path.");
  const root = resolve(entry.path);
  const ancestors = rootIdentity(root);
  const rootReal = realpathSync(root);
  const commit = gitHead(root);
  const notes: string[] = [];
  const docs: LocalDocument[] = [];
  let total = 0;
  let seen = 0;
  let lines = 0;
  let sectionCount = 0;
  const index = entry.index ? resolve(entry.index) : join(root, "README.md");
  let indexContent = "";
  const globBudget = { remaining: 25_000_000 };
  const includes = (entry.include ?? ["**/*.md", "**/*.mdx", "**/*.txt"]).map(compileLocalGlob);
  const excludes = (entry.exclude ?? []).map(compileLocalGlob);
  const observations: (() => void)[] = [];
  const changed = (): never => { throw new Error("Local source changed during retrieval; retry. No stale copy was served."); };
  const validate = (): void => {
    if (rootIdentity(root) !== ancestors || realpathSync(root) !== rootReal || gitHead(root) !== commit) changed();
    for (const check of observations) check();
    if (rootIdentity(root) !== ancestors || gitHead(root) !== commit) changed();
  };
  const eligible = (file: string): boolean => includes.some((match) => match(file, globBudget))
    && !excludes.some((match) => match(file, globBudget));
  const walk = (dir: string): void => {
    const stamp = identity(dir);
    // Cap enumeration before materializing or sorting a whole directory.
    const entries: Dirent[] = [];
    const directory = opendirSync(dir);
    try {
      for (let item = directory.readSync(); item !== null; item = directory.readSync()) {
        if (++seen > LOCAL_MAX_FILES) throw new Error("Local source exceeds the 5000-entry scan limit; narrow its path.");
        entries.push(item);
      }
    } finally { directory.closeSync(); }
    entries.sort((a, b) => a.name.localeCompare(b.name, "en"));
    observations.push(() => { if (identity(dir) !== stamp) changed(); });
    for (const item of entries) {
      if (secret(item.name)) continue;
      const full = join(dir, item.name);
      const rel = posix(relative(root, full));
      if (checkPath(root, rootReal, rel) !== "ok") { notes.push(`Skipped unsafe path: ${clipText(rel, 200)}`); continue; }
      if (item.isDirectory()) {
        if (!excludes.some((match) => match(rel + "/", globBudget))) walk(full);
        continue;
      }
      if (!item.isFile() || !eligible(rel)) continue;
      const before = lstatSync(full);
      const text = readBoundedRegularFile(full, LOCAL_FILE_MAX_BYTES);
      if (text === undefined) throw new Error("A selected local file is unreadable or exceeds 4 MiB; narrow include/exclude and retry.");
      // Recheck containment and identity after reading, including directory swaps.
      if (checkPath(root, rootReal, rel) !== "ok" || realpathSync(root) !== rootReal) throw new Error("Local source changed while reading; retry.");
      const after = lstatSync(full);
      if (before.ino !== after.ino || before.dev !== after.dev || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || before.size !== after.size) throw new Error("Local file changed while reading; retry.");
      total += Buffer.byteLength(text);
      if (total > LOCAL_TOTAL_MAX_BYTES) throw new Error("Local source exceeds 32 MiB; narrow include/exclude.");
      const digest = hash(text);
      const stamp = identity(full);
      observations.push(() => {
        if (checkPath(root, rootReal, rel) !== "ok" || identity(full) !== stamp) changed();
        const live = readBoundedRegularFile(full, LOCAL_FILE_MAX_BYTES);
        if (live === undefined || hash(live) !== digest || identity(full) !== stamp) changed();
      });
      // Binary files still affect the snapshot: an edit may make one searchable text.
      if (text.includes("\0")) { notes.push(`Skipped binary file: ${clipText(rel, 200)}`); continue; }
      for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) lines++;
      if (++lines > LOCAL_MAX_LINES) throw new Error("Local source exceeds the 100000-line limit.");
      if (full === index) {
        if (Buffer.byteLength(text) > LOCAL_INDEX_MAX_BYTES) throw new Error("Local index exceeds 256 KiB.");
        indexContent = text;
      }
      const metadata = parseLocalMetadata(text);
      const mtime = after.mtime.toISOString();
      const sections = splitSections(text, true, LOCAL_MAX_SECTIONS - sectionCount).map((section): LocalSection => ({ ...section, local: {
        file: posix(full), heading: clipText(section.heading, 300), startLine: section.startLine!, endLine: section.endLine!, commit, mtime, metadata,
      } }));
      sectionCount += sections.length;
      docs.push({ file: posix(full), mtime, hash: digest, metadata, sections });
    }
  };
  walk(root);
  validate();
  if (entry.index && (!inside(root, index) || relative(root, index).split(sep).some(secret))) throw new Error("Local index must be an eligible file inside the source path.");
  const indexDoc = docs.find((d) => d.file === posix(index));
  if (entry.index && !indexDoc) throw new Error("Local index is missing, excluded, or unsafe; no cached copy was served.");
  const listed: LocalDocument[] = [];
  const docsByPath = new Map(docs.map((doc) => [doc.file, doc]));
  const listedFiles = new Set<string>();
  if (indexDoc) {
    for (const link of indexTargets(indexContent)) {
      let target: string;
      try { target = decodeURIComponent(link.split(/[?#]/)[0]!); } catch { continue; }
      if (!target || /^[a-z][a-z\d+.-]*:/i.test(target) || isAbsolute(target)) continue;
      const doc = docsByPath.get(posix(resolve(dirname(index), target)));
      if (doc && !listedFiles.has(doc.file)) { listedFiles.add(doc.file); listed.push(doc); }
    }
  }
  const revision = hash(JSON.stringify({ root: rootReal, commit, docs: docs.map((d) => [d.file, d.hash, d.mtime]) }));
  // Namespaced by source identity: two projects may use the same library name.
  if (options.cache !== false) try {
    const cache = cacheRoot();
    if (cache === root || cache === rootReal || inside(root, cache) || inside(rootReal, cache)) {
      notes.push("Local index cache is inside the source directory; caching skipped to keep the source read-only.");
    } else if (ensureCacheRoot(cache)) {
      const destination = join(cache, `local-${hash(rootReal + JSON.stringify([entry.include, entry.exclude, entry.index])).slice(0, 24)}.json`);
      // Compact derived metadata only; cap each encoded chunk before joining them.
      const chunks: string[] = [];
      let bytes = 0;
      for (const { sections, ...doc } of docs) {
        const chunk = JSON.stringify({ ...doc, sections: sections.map(({ local }) => [local.heading, local.startLine, local.endLine]) });
        bytes += Buffer.byteLength(chunk) + 1;
        if (bytes > LOCAL_CACHE_MAX_BYTES - 1024) throw new Error("Local index cache exceeds 4 MiB.");
        chunks.push(chunk);
      }
      const data = `{"schemaVersion":2,"revision":"${revision}","commit":${JSON.stringify(commit)},"documents":[${chunks.join(",")}]}`;
      if (readBoundedRegularFile(destination, LOCAL_CACHE_MAX_BYTES) !== data) writeAtomic(destination, data);
    }
  } catch { notes.push("Local index cache could not be written; results were read from the checkout."); }
  const selected = currentOnly ? docs.filter((d) => d.metadata.status?.toLowerCase() === "current") : docs;
  validate();
  return { validate, commit, revision, documents: selected, sections: selected.flatMap((d) => d.sections), listed: (indexDoc ? listed : docs).filter((d) => selected.includes(d)), notes };
}

export function localCitationText(citation: LocalCitation): string {
  const { file, heading, startLine, endLine, commit, mtime, metadata } = citation;
  // Only fixed, server-authored facts belong outside the retrieved-data boundary.
  // File names, headings and every metadata value can contain document-authored instructions.
  const status = metadata.status?.toLowerCase();
  const retired = status === "superseded" ? " · WARNING: SUPERSEDED" : status === "retired" ? " · WARNING: RETIRED" : "";
  const fields = [
    `Version: ${clipText(metadata.version ?? "unknown", 200)} · Status: ${clipText(metadata.status ?? "unknown", 200)}`,
    ...Object.entries(metadata).filter(([key]) => key !== "version" && key !== "status")
      .map(([key, value]) => `${key === "lastReviewed" ? "Last reviewed" : key[0]!.toUpperCase() + key.slice(1)}: ${clipText(value, 200)}`),
  ];
  const details = `${clipText(file, 4096)}:${startLine}-${endLine} · heading: ${clipText(heading, 300)}\n${fields.join(" · ")}`;
  return `Source: local checkout · commit: ${commit ?? "none (unversioned)"} · mtime: ${mtime}${retired}\n${fitRetrievedText(details, Number.MAX_SAFE_INTEGER)}`;
}

const LOCAL_BUDGET_REFUSAL = "Response budget cannot hold a local citation and excerpt; increase maxTokens.";

/** Reserve diagnostics before spending the content budget; paths stay inside a data fence. */
function localNotesFooter(notes: string[], limit: number): string {
  if (!notes.length) return "";
  const budget = Math.min(1600, Math.floor(limit / 4));
  const summary = `\n\nIndexing notes: ${notes.length} (details may be shortened).`;
  if (summary.length > budget) return "";
  const details = fitRetrievedTextDetailed(notes.slice(0, 10).join("\n"), budget - summary.length - 1, true).text;
  return summary + (details ? "\n" + details : "");
}

function formatDocuments(snapshot: LocalSnapshot, limit: number): { text: string; refused?: boolean } {
  const footer = localNotesFooter(snapshot.notes, limit);
  const contentLimit = limit - footer.length;
  let text = `Local documents · commit: ${snapshot.commit ?? "none (unversioned)"}\n`;
  let shown = 0;
  const omission = (count: number): string => `${count} documents omitted by the response budget; increase maxTokens or use a topic.`;
  for (const doc of snapshot.listed) {
    const citation = doc.sections[0]?.local ?? { file: doc.file, heading: "(empty)", startLine: 1, endLine: 1, commit: snapshot.commit, mtime: doc.mtime, metadata: doc.metadata };
    const row = localCitationText(citation) + "\n\n";
    const remaining = snapshot.listed.length - shown - 1;
    if (text.length + row.length + (remaining ? omission(remaining).length : 0) > contentLimit) break;
    text += row;
    shown++;
  }
  if (snapshot.listed.length === 0) text += "No eligible documents listed in the index.";
  else if (shown < snapshot.listed.length) text += omission(snapshot.listed.length - shown);
  if (text.length > contentLimit || (snapshot.listed.length > 0 && shown === 0)) {
    return { text: LOCAL_BUDGET_REFUSAL, refused: true };
  }
  return { text: text + footer };
}

export function localDocumentsResult(entry: LibraryEntry, currentOnly = false, maxTokens = 4000): { text: string; failed: boolean } {
  try {
    const snapshot = readLocalLibrary(entry, currentOnly);
    const result = formatDocuments(snapshot, maxTokens * 4);
    snapshot.validate();
    return { text: result.text, failed: result.refused === true };
  } catch { return { text: "Local documents unavailable: check the source directory, index, permissions and size limits. No stale copy was served.", failed: true }; }
}

export function localDocumentsText(entry: LibraryEntry, currentOnly = false, maxTokens = 4000): string {
  return localDocumentsResult(entry, currentOnly, maxTokens).text;
}

export function localGetDocs(entry: LibraryEntry, args: { topic?: string; currentOnly?: boolean; maxTokens?: number; version?: string; mode?: string }): { text: string; matched: number; snapshot?: LocalSnapshot; refused?: boolean } {
  try {
    const snapshot = readLocalLibrary(entry, args.currentOnly);
    const finish = (result: { text: string; matched: number; refused?: boolean }) => {
      snapshot.validate();
      return { ...result, snapshot };
    };
    const limit = (args.maxTokens ?? 4000) * 4;
    const versionNote = args.version ? "Local sources serve the current checkout; the requested version is not matched.\n\n" : "";
    if (!args.topic?.trim()) {
      const result = formatDocuments(snapshot, limit - versionNote.length);
      return finish({ ...result, text: result.refused ? result.text : versionNote + result.text, matched: 0 });
    }
    const footer = localNotesFooter(snapshot.notes, limit);
    const contentLimit = limit - footer.length;
    // Match accounting uses the same cleaned body that rendering emits: raw CRLF,
    // terminal escapes and invisible characters must not move the excerpt boundary.
    const readableSections = snapshot.sections.map((section) => ({ ...section, body: cleanDocumentText(section.body) }));
    const ranked = rankSplitSections(readableSections, args.topic)
      .filter((section) => section.body.trim().length > 0) as (LocalSection & { score: number })[];
    const snippets = args.mode === "snippets" ? rankSplitSnippets(snapshot.sections, args.topic) : undefined;
    const selected = snippets ? snippets.map((snippet) => ({ section: snapshot.sections[snippet.sectionIndex]!, snippet }))
      : ranked.map((section) => ({ section, snippet: undefined }));
    let text = versionNote;
    let matched = 0;
    for (const { section, snippet } of selected) {
      const citation = localCitationText(section.local);
      const separator = text ? "\n\n" : "";
      const room = contentLimit - text.length - separator.length - citation.length - 2;
      if (room <= 0) continue;
      let body: string;
      if (snippet) {
        const rendered = assembleSnippetsDetailed([snippet], Math.floor(room / 4), 0, true);
        if (!rendered.rendered.some((s) => cleanDocumentText(s.snippet.code).slice(0, s.codeChars).trim().length > 0)) continue;
        body = rendered.text;
      } else {
        const rendered = renderSection(section);
        const fitted = fitRetrievedTextDetailed(rendered, room, true);
        const bodyStart = rendered.length - section.body.length;
        if (!section.body.slice(0, Math.max(0, fitted.bodyChars - bodyStart)).trim()) continue;
        body = fitted.text;
      }
      if (!body) continue;
      text += separator + citation + "\n\n" + body;
      matched++;
    }
    if (!matched) {
      if (selected.length) return finish({ text: LOCAL_BUDGET_REFUSAL, matched: 0, refused: true });
      const noMatch = versionNote + "No matching local sections in the current checkout.";
      if (noMatch.length > contentLimit) return finish({ text: LOCAL_BUDGET_REFUSAL, matched: 0, refused: true });
      return finish({ text: noMatch + footer, matched: 0 });
    }
    return finish({ text: text + footer, matched });
  } catch { return { text: "Local source unavailable or changed during indexing. Check the path, index, permissions and size limits, then retry. No stale copy was served.", matched: 0, refused: true }; }
}
