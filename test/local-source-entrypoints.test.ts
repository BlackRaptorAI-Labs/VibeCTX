import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { LOCAL_MAX_FILES, localDocumentsResult, localDocumentsText, readLocalLibrary } from "../src/local-sources.js";
import type { LibraryEntry, Registry } from "../src/registry.js";
import { startServer } from "../src/server.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, opendirSync: vi.fn(actual.opendirSync) };
});

let root: string;
let entry: LibraryEntry;
let registry: Registry;
const previousEnv = { ...process.env };
const originalOpendir = vi.mocked(fs.opendirSync).getMockImplementation()!;

beforeEach(() => {
  vi.mocked(fs.opendirSync).mockImplementation(originalOpendir);
  root = fs.mkdtempSync(join(tmpdir(), "vibectx-local-entrypoints-"));
  fs.mkdirSync(join(root, "docs"));
  fs.writeFileSync(join(root, "docs/README.md"), "# Index\n\n[Operations](ops.md)\n");
  fs.writeFileSync(join(root, "docs/ops.md"), "# Operations\nVersion: 2\nStatus: Current\n\nTurbine instructions.\n");
  entry = { name: "local-docs", type: "local", path: join(root, "docs"), index: join(root, "docs/README.md"), urls: [] };
  registry = { entries: new Map([[entry.name, entry]]) };
  process.env.VIBECTX_CACHE_DIR = join(root, "cache");
  process.env.VIBECTX_NO_LOG = "1";
});

afterEach(() => {
  vi.restoreAllMocks();
  process.env = { ...previousEnv };
  fs.rmSync(root, { recursive: true, force: true });
});

describe("local document listing failures", () => {
  it("preserves refusal status while retaining the text-only helper", () => {
    const result = localDocumentsResult(entry, false, 1);
    expect(result.failed).toBe(true);
    expect(result.text).toContain("Response budget cannot hold");
    expect(localDocumentsText(entry, false, 1)).toBe(result.text);
  });

  it("sets MCP isError for a budget refusal and missing explicit index, with successful valid listings", async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const started = await startServer(registry, serverTransport, { cwd: root, env: {} });
    const client = new Client({ name: "local-list-regression", version: "1.0.0" }, { capabilities: {} });
    await client.connect(clientTransport);
    try {
      const success = await client.callTool({ name: "list_documents", arguments: { library: entry.name } });
      expect(success.isError).not.toBe(true);
      expect(JSON.stringify(success)).toContain("ops.md");
      const refused = await client.callTool({ name: "list_documents", arguments: { library: entry.name, maxTokens: 1 } });
      expect(refused.isError).toBe(true);
      expect(JSON.stringify(refused)).toContain("Response budget cannot hold");
      fs.unlinkSync(entry.index!);
      const unavailable = await client.callTool({ name: "list_documents", arguments: { library: entry.name } });
      expect(unavailable.isError).toBe(true);
      expect(JSON.stringify(unavailable)).toContain("No stale copy was served");
    } finally { await client.close(); await started.closed; }
  });
});

describe("bounded local directory enumeration", () => {
  it("stops directory reads at the first excess entry and closes the handle", () => {
    let reads = 0;
    let closes = 0;
    vi.spyOn(fs, "opendirSync").mockImplementation(() => ({
      readSync: () => { reads++; return { name: `ignored-${reads}` }; },
      closeSync: () => { closes++; },
    }) as unknown as fs.Dir);
    expect(() => readLocalLibrary(entry)).toThrow(/5000-entry scan limit/);
    expect(reads).toBe(LOCAL_MAX_FILES + 1);
    expect(closes).toBe(1);
  });
});

describe("selected binary files participate in snapshot validation", () => {
  it("detects binary-to-text mutation after the snapshot was read", () => {
    const file = join(entry.path!, "binary.md");
    fs.writeFileSync(file, "# Binary\n\0hidden\n");
    const snapshot = readLocalLibrary(entry);
    expect(snapshot.documents.some((doc) => doc.file === file)).toBe(false);
    expect(snapshot.notes.join(" ")).toContain("Skipped binary file");
    fs.writeFileSync(file, "# Binary\nnew text\n");
    expect(() => snapshot.validate()).toThrow(/changed/);
  });

  it("refuses a binary-to-text transition while scanning a later directory", () => {
    const file = join(entry.path!, "a.md");
    fs.writeFileSync(file, "# Binary\n\0hidden\n");
    fs.mkdirSync(join(entry.path!, "z"));
    const original = vi.mocked(fs.opendirSync).getMockImplementation()!;
    vi.spyOn(fs, "opendirSync").mockImplementation(((path: fs.PathLike, options: unknown) => {
      if (String(path) === join(entry.path!, "z")) fs.writeFileSync(file, "# Binary\nnew text\n");
      return original(path, options as never);
    }) as typeof fs.opendirSync);
    expect(() => readLocalLibrary(entry)).toThrow(/changed/);
  });
});
