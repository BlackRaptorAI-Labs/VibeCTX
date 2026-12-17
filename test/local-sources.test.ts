import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { loadDiscoveredRegistry, loadRegistry, type LibraryEntry, type Registry } from "../src/registry.js";
import { readConfigFile } from "../src/config.js";
import { localDocumentsText, localGlob, parseLocalMetadata, readLocalLibrary } from "../src/local-sources.js";
import { getDocsDetailed, getDocsToolText } from "../src/get-docs.js";
import { formatSearchResults, runSearch } from "../src/search.js";
import { listLibrariesText } from "../src/list-libraries.js";
import { getLibraryDoc } from "../src/fetcher.js";
import { writeCache } from "../src/cache.js";
import { startServer } from "../src/server.js";
import { refreshToolText } from "../src/refresh.js";

let project: string;
let cache: string;
let entry: LibraryEntry;
let network: ReturnType<typeof vi.fn>;
const envBefore = { ...process.env };
const current = '# Operations\n\n**Version:** 2.1\n**Status:** Current\n**Type:** Runbook\n**Owner:** Energy Ops\n**Last reviewed:** 2026-12-16\n\n## Turbine startup\n\nOpen the turbine valve carefully.\n\n```sh\n# This is code, not a heading\nstart turbine\n```\n';
function put(name: string, content: string): void {
  mkdirSync(join(project, "docs", name, ".."), { recursive: true });
  writeFileSync(join(project, "docs", name), content);
}
function config(overrides = {}): string {
  const file = join(project, "vibectx.config.json");
  writeFileSync(file, JSON.stringify({ libraries: [{ name: "company-docs", type: "local", path: "./docs", index: "./docs/README.md", include: ["**/*.md"], exclude: ["**/*.json", "**/*.sql", "**/*.crt", "**/*.py"], ...overrides }] }));
  return file;
}
const registry = (): Registry => ({ entries: new Map([[entry.name, entry]]) });
function git(...args: string[]): string {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_NAME: "fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid" };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY"]) delete env[key];
  return execFileSync("git", ["-C", project, ...args], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

beforeEach(() => {
  project = mkdtempSync(join(tmpdir(), "vibectx-local-project-"));
  cache = mkdtempSync(join(tmpdir(), "vibectx-local-cache-"));
  process.env.VIBECTX_CACHE_DIR = cache;
  process.env.VIBECTX_NO_LOG = "1";
  put("README.md", "# Documentation index\n\n[Operations](ops.md)\n[Old](old.md)\n[Retired](retired.md)\n[Outside](../../private.md)\n[Online](https://example.invalid/private)\n");
  put("ops.md", current);
  put("old.md", "# Old operations\nVersion: 1.0\nStatus: Superseded\n\n## Turbine startup\nOld turbine valve procedure.\n");
  put("retired.md", "# Retired operations\nVersion: 0.1\nStatus: Retired\n\n## Turbine startup\nRetired turbine procedure.\n");
  entry = readConfigFile(config()).libraries[0]!;
  network = vi.fn(() => { throw new Error("Local sources must never use the network"); });
  vi.stubGlobal("fetch", network);
});
afterEach(() => {
  process.env = { ...envBefore };
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(project, { recursive: true, force: true });
  rmSync(cache, { recursive: true, force: true });
});

describe("local documentation sources", () => {
  it("loads config-relative paths independently of the server cwd and preserves legacy https configs", () => {
    expect(entry.path).toBe(join(project, "docs"));
    expect(entry.index).toBe(join(project, "docs/README.md"));
    const reg = loadRegistry(config(), { cwd: tmpdir() });
    expect(reg.entries.get("company-docs")?.type).toBe("local");
    expect(reg.entries.get("react")?.urls[0]).toMatch(/^https:/);
    expect(listLibrariesText(reg)).toContain("[local · live checkout]");
    writeFileSync(join(project, "legacy.json"), JSON.stringify({ libraries: [{ name: "company", urls: ["https://example.com/docs"] }] }));
    expect(readConfigFile(join(project, "legacy.json")).libraries[0]).toEqual({ name: "company", urls: ["https://example.com/docs"] });
  });
  it.each([{ path: undefined }, { urls: ["https://example.com"] }, { versionUrls: { "1": ["https://example.com"] } }, { index: "" }, { include: [""] }])("refuses malformed or mixed local configuration %j", (overrides) => {
    expect(() => readConfigFile(config(overrides))).toThrow();
  });
  it("parses bold, plain, YAML and table headers without reading fenced examples as metadata", () => {
    const wanted = { version: "2.1", status: "Current", type: "Runbook", owner: "Energy Ops", lastReviewed: "2026-12-16" };
    expect(parseLocalMetadata(current)).toEqual(wanted);
    expect(parseLocalMetadata('---\nVersion: "2.1"\nStatus: Current\nType: Runbook\nOwner: Energy Ops\nLast reviewed: 2026-12-16\n---\n# Title')).toEqual(wanted);
    expect(parseLocalMetadata('# Title\n\n| Version | 2.1 |\n| Status | Current |\n| Type | Runbook |\n| Owner | Energy Ops |\n| Last reviewed | 2026-12-16 |')).toEqual(wanted);
    expect(parseLocalMetadata('# Title\n\n```\nStatus: Current\n```')).toEqual({});
  });
  it("returns real heading, file:line citations, metadata, mtime and commit in get_docs and search", async () => {
    git("init", "-q"); git("add", "."); git("commit", "-qm", "docs");
    const commit = git("rev-parse", "HEAD");
    const got = await getDocsToolText(registry(), { library: entry.name, topic: "turbine startup", currentOnly: true });
    expect(got).toContain(join(project, "docs/ops.md") + ":9-16");
    expect(got).toContain("heading: Turbine startup");
    expect(got).toContain(`commit: ${commit}`);
    expect(got).toContain(`mtime: ${statSync(join(project, "docs/ops.md")).mtime.toISOString()}`);
    expect(got).toContain("Version: 2.1");
    expect(got).toContain("Last reviewed: 2026-12-16");
    const outcome = runSearch(registry(), { query: "turbine startup", currentOnly: true });
    const section = outcome.groups[0]!.sections.find((s) => s.heading === "Turbine startup")!;
    expect(section.local).toMatchObject({ file: join(project, "docs/ops.md"), startLine: 9, endLine: 16, commit, metadata: { status: "Current" } });
    expect(formatSearchResults(outcome)).toContain(join(project, "docs/ops.md") + ":9-16");
    expect(network).not.toHaveBeenCalled();
  });
  it("excludes missing and non-Current statuses when requested and marks Superseded and Retired", async () => {
    put("unknown.md", "# Unknown\n\nTurbine startup with no metadata.");
    const all = await getDocsToolText(registry(), { library: entry.name, topic: "turbine" });
    expect(all).toContain("WARNING: SUPERSEDED"); expect(all).toContain("WARNING: RETIRED");
    const active = await getDocsToolText(registry(), { library: entry.name, topic: "turbine", currentOnly: true });
    expect(active).not.toMatch(/old\.md|retired\.md|unknown\.md/);
    expect(runSearch(registry(), { query: "turbine", currentOnly: true }).groups.flatMap((g) => g.sections).every((s) => s.local?.metadata.status === "Current")).toBe(true);
  });
  it("lists index-linked documents in index order with their own version and status; ignores outside/network links", () => {
    const listed = readLocalLibrary(entry).listed;
    expect(listed.map((d) => d.file.split("/").at(-1))).toEqual(["ops.md", "old.md", "retired.md"]);
    const text = localDocumentsText(entry);
    expect(text).toContain("Version: 2.1 · Status: Current");
    expect(text).toContain("Version: 1.0 · Status: Superseded");
    expect(localDocumentsText(entry, true)).not.toContain("old.md");
    expect(network).not.toHaveBeenCalled();
  });
  it("detects changed bytes with identical file size and restored mtime, never serving a stale cache", async () => {
    await getDocsToolText(registry(), { library: entry.name, topic: "turbine", currentOnly: true });
    runSearch(registry(), { query: "turbine", currentOnly: true });
    const path = join(project, "docs/ops.md");
    const before = statSync(path);
    const first = readLocalLibrary(entry);
    writeFileSync(path, current.replaceAll("turbine", "reactor").replaceAll("Turbine", "Reactor"));
    utimesSync(path, before.atime, before.mtime);
    expect(statSync(path).size).toBe(before.size);
    const next = readLocalLibrary(entry);
    expect(next.revision).not.toBe(first.revision);
    const got = await getDocsToolText(registry(), { library: entry.name, topic: "reactor", currentOnly: true });
    expect(got).toContain("reactor valve"); expect(got).not.toContain("turbine valve");
    expect(runSearch(registry(), { query: "reactor", currentOnly: true }).groups[0]!.sections.some((s) => s.body.includes("reactor valve"))).toBe(true);
    expect(runSearch(registry(), { query: "turbine", currentOnly: true }).groups).toEqual([]);
  });
  it("reindexes on Git HEAD changes even when all document bytes and mtimes are unchanged", () => {
    git("init", "-q"); git("add", "."); git("commit", "-qm", "first");
    const first = readLocalLibrary(entry);
    git("commit", "--allow-empty", "-qm", "second");
    const second = readLocalLibrary(entry);
    expect(second.revision).not.toBe(first.revision);
    expect(second.commit).not.toBe(first.commit);
    expect(second.sections[0]!.local.commit).toBe(git("rev-parse", "HEAD"));
  });
  it("does not resurrect deleted files or an unreadable/missing source from cache", async () => {
    readLocalLibrary(entry);
    rmSync(join(project, "docs/ops.md"));
    expect((await getDocsToolText(registry(), { library: entry.name, topic: "valve", currentOnly: true }))).not.toContain("Open the turbine valve");
    rmSync(join(project, "docs"), { recursive: true });
    const got = await getDocsDetailed(entry, { topic: "turbine" });
    expect(got.refused).toBe(true); expect(got.text).toContain("No stale copy was served");
    expect(runSearch(registry(), { query: "turbine" }).notes.join(" ")).toContain("no stale copy was searched");
  });
  it("refuses symlink escapes through files, directories, the index, and the root", async () => {
    const outside = join(project, "private.md");
    writeFileSync(outside, "# Private\n\nCANARYSECRET escape turbine");
    symlinkSync(outside, join(project, "docs/escape.md"));
    symlinkSync(project, join(project, "docs/escape-dir"));
    symlinkSync(join(project, "docs/ops.md"), join(project, "docs/inside-link.md"));
    const got = await getDocsToolText(registry(), { library: entry.name, topic: "escape turbine" });
    expect(got).not.toContain("CANARYSECRET");
    expect(readLocalLibrary(entry).documents.map((d) => d.file).join(" ")).not.toMatch(/escape|inside-link/);
    rmSync(join(project, "docs/README.md")); symlinkSync(outside, join(project, "docs/README.md"));
    expect(() => readLocalLibrary(entry)).toThrow(/index/);
    expect(() => readLocalLibrary({ ...entry, index: outside })).toThrow(/index/);
    symlinkSync(join(project, "docs"), join(project, "linked-docs"));
    expect(() => readLocalLibrary({ ...entry, path: join(project, "linked-docs") })).toThrow(/real directory/);
    expect(readFileSync(outside, "utf8")).toContain("CANARYSECRET");
  });
  it("skips hidden folders, keys and certificates even with broad include rules", () => {
    for (const name of [".env", ".env.md", ".git/secret.md", ".private/data.md", "keys/key.md", "secrets.md", "credentials.json", "id_rsa", "tls.crt", "cert.pem", "private-key.md", "node.key", "certificates/root.md"]) put(name, "CANARYSECRET turbine");
    put("safe/nested.md", "# Nested\n\nA safe turbine note.");
    const files = readLocalLibrary({ ...entry, include: ["**/*"], exclude: [] }).documents;
    expect(files.some((d) => d.file.endsWith("safe/nested.md"))).toBe(true);
    expect(files.flatMap((d) => d.sections).map((s) => s.body).join(" ")).not.toContain("CANARYSECRET");
    expect(network).not.toHaveBeenCalled();
  });
  it("applies include/exclude globs at the source root and below it", () => {
    expect(localGlob("**/*.md", "a.md")).toBe(true);
    expect(localGlob("**/*.md", "a/b/c.md")).toBe(true);
    expect(localGlob("notes/?.md", "notes/a.md")).toBe(true);
    put("safe/nested.md", "# Nested\ncontent"); put("safe/config.json", "{\"secret\":1}");
    const files = readLocalLibrary({ ...entry, exclude: ["safe/**"] }).documents.map((d) => d.file);
    expect(files.some((f) => f.includes("safe/"))).toBe(false);
  });
  it("keeps the checkout read-only and writes a private namespaced index under the cache root", () => {
    const path = join(project, "docs/ops.md");
    const before = statSync(path);
    const snapshot = readLocalLibrary(entry);
    expect(snapshot.commit).toBeNull();
    expect(statSync(path).mtimeMs).toBe(before.mtimeMs);
    const indexes = readdirSync(cache).filter((n) => /^local-.*\.json$/.test(n));
    expect(indexes).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(cache, indexes[0]!), "utf8")).revision).toBe(snapshot.revision);
    expect(lstatSync(join(cache, indexes[0]!)).mode & 0o777).toBe(0o600);
    writeFileSync(join(cache, indexes[0]!), "stale planted content");
    expect(readLocalLibrary(entry).revision).toBe(snapshot.revision);
    expect(readFileSync(join(cache, indexes[0]!), "utf8")).not.toContain("planted");
    expect(existsSync(join(project, "docs/.vibectx"))).toBe(false);
  });
  it("warm/refresh fetching of local entries never takes an HTTPS path, even offline or forced", async () => {
    expect((await getLibraryDoc(entry, { forceRefresh: true }))?.content).toContain("turbine valve");
    expect((await getLibraryDoc(entry, { offline: true }))?.stale).toBe(false);
    expect(network).not.toHaveBeenCalled();
  });
  it("mixes live local docs and existing HTTPS cache results without changing HTTPS behavior", () => {
    const remote: LibraryEntry = { name: "remote", urls: ["https://example.com/docs"] };
    writeCache(remote.name, remote.urls[0]!, "# Remote turbine\n\nRemote turbine controls.");
    const reg: Registry = { entries: new Map([[entry.name, entry], [remote.name, remote]]) };
    const result = runSearch(reg, { query: "turbine", currentOnly: true });
    expect(result.searched).toBe(2);
    expect(result.groups.map((g) => g.library).sort()).toEqual([entry.name, "remote"]);
    expect(result.groups.find((g) => g.library === "remote")?.local).toBeUndefined();
    expect(network).not.toHaveBeenCalled();
  });
  it("works in a fresh project with committed config and no warm/setup; MCP local calls never elicit consent or start online work", async () => {
    git("init", "-q"); git("add", "."); git("commit", "-qm", "fresh docs");
    const reg = loadDiscoveredRegistry({ cwd: project, env: {}, home: project });
    let online = 0;
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const started = await startServer(reg, serverTransport, { cwd: project, env: {}, autowarmFetchDoc: async () => { online++; return undefined; } });
    const client = new Client({ name: "local-fixture", version: "1.0.0" }, { capabilities: { elicitation: { form: {} } } });
    const elicit = vi.fn(async () => ({ action: "decline" as const }));
    client.setRequestHandler(ElicitRequestSchema, elicit);
    await client.connect(clientTransport);
    try {
      const tools = (await client.listTools()).tools.map((t) => t.name);
      expect(tools).toContain("list_documents");
      const get = await client.callTool({ name: "get_docs", arguments: { library: entry.name, topic: "turbine startup", currentOnly: true } });
      expect(JSON.stringify(get)).toContain("ops.md:9-16");
      const list = await client.callTool({ name: "list_documents", arguments: { library: entry.name, currentOnly: true } });
      expect(JSON.stringify(list)).toContain("Version: 2.1"); expect(JSON.stringify(list)).not.toContain("old.md");
      const search = await client.callTool({ name: "search", arguments: { query: "turbine", libraries: [entry.name], currentOnly: true } });
      expect(JSON.stringify(search)).toContain("ops.md");
      const refresh = await client.callTool({ name: "refresh", arguments: { library: entry.name } });
      expect(JSON.stringify(refresh)).toContain("reindexed live checkout");
      const doctor = await client.callTool({ name: "doctor", arguments: { library: entry.name } });
      expect(doctor.isError).not.toBe(true);
      expect(elicit).not.toHaveBeenCalled(); expect(online).toBe(0); expect(started.autowarm).toBeUndefined(); expect(network).not.toHaveBeenCalled();
    } finally { await client.close(); await started.closed; }
  });
});

it("local snippets retain section citations and context; a requested version is disclosed even without topic", async () => {
  const got = await getDocsDetailed(entry, { topic: "turbine", mode: "snippets", currentOnly: true, version: "1.0.0" });
  expect(got.text).toContain("ops.md:9-16");
  expect(got.text).toContain("start turbine");
  expect(got.text).toContain("Operations > Turbine startup");
  expect(got.text).toContain("requested version is not matched");
  const list = await getDocsDetailed(entry, { version: "1.0.0" });
  expect(list.text).toContain("requested version is not matched");
  const tiny = await getDocsDetailed(entry, { topic: "turbine", currentOnly: true, maxTokens: 1 });
  expect(tiny.refused).toBe(true); expect(tiny.text).not.toContain("Open the turbine");
});

it("a secret source root cannot bypass hard exclusions", () => {
  const root = join(project, "secrets");
  mkdirSync(root); writeFileSync(join(root, "public.md"), "PRIVATECONTENT");
  expect(() => readLocalLibrary({ ...entry, path: root, index: undefined })).toThrow(/secret/);
});

it("never writes through a symlink cache root or into the documentation source", () => {
  const linked = join(project, "cache-link");
  symlinkSync(cache, linked);
  process.env.VIBECTX_CACHE_DIR = linked;
  expect(readLocalLibrary(entry).documents.length).toBeGreaterThan(0);
  expect(readdirSync(cache)).toEqual([]);
  process.env.VIBECTX_CACHE_DIR = join(project, "docs/cache");
  expect(readLocalLibrary(entry).notes.join(" ")).toContain("caching skipped");
  expect(existsSync(join(project, "docs/cache"))).toBe(false);
});

it("refuses unreadable or oversized selected files and an excluded explicit index instead of using cached content", () => {
  readLocalLibrary(entry);
  expect(() => readLocalLibrary({ ...entry, exclude: ["**/README.md"] })).toThrow(/index/);
  const path = join(project, "docs/ops.md");
  chmodSync(path, 0);
  try { expect(() => readLocalLibrary(entry)).toThrow(/unreadable/); }
  finally { chmodSync(path, 0o600); }
  writeFileSync(path, "x".repeat(4 * 1024 * 1024 + 1));
  expect(() => readLocalLibrary(entry)).toThrow(/exceeds 4 MiB/);
});

it("handles a missing optional index and common metadata header tables", () => {
  rmSync(join(project, "docs/README.md"));
  expect(readLocalLibrary({ ...entry, index: undefined }).listed).toHaveLength(3);
  expect(parseLocalMetadata('# Title\n\n| Field | Value |\n| --- | --- |\n| **Version** | 3 |\n| Status | **Current** |')).toMatchObject({ version: "3", status: "Current" });
  expect(parseLocalMetadata('# Title\n\n- **Status:** Current\n- **Owner:** Ops')).toEqual({ status: "Current", owner: "Ops" });
});


it("a local refresh reindexes without polluting or evicting the HTTPS search cache", async () => {
  const result = await refreshToolText(registry(), entry.name);
  expect(result).toContain("reindexed live checkout");
  expect(network).not.toHaveBeenCalled();
  expect(readdirSync(cache)).not.toContain("index.json");
});
