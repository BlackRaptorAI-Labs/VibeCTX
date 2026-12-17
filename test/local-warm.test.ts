import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { LibraryEntry, Registry } from "../src/registry.js";
import { runWarm, warmExitCode, formatWarmTable, type WarmOptions } from "../src/warm.js";
import { startAutowarm, resetAutowarm } from "../src/autowarm.js";
import { indexCachedDocument, readIndex, resetSearchIndexMemo } from "../src/search-index.js";

let project: string;
let cache: string;
let local: LibraryEntry;
let network: ReturnType<typeof vi.fn>;
const remoteUrl = "https://example.com/docs";
const registry = (): Registry => ({ entries: new Map([[local.name, local]]) });

beforeEach(() => {
  project = mkdtempSync(join(tmpdir(), "vibectx-local-warm-"));
  cache = join(project, "cache");
  vi.stubEnv("VIBECTX_CACHE_DIR", cache);
  vi.stubEnv("VIBECTX_NO_LOG", "1");
  network = vi.fn(() => { throw new Error("Local warm must not use the network"); });
  vi.stubGlobal("fetch", network);
  resetSearchIndexMemo();
  resetAutowarm();
  const path = join(project, "docs");
  mkdirSync(path);
  writeFileSync(join(path, "README.md"), "# Index\n\n[Operations](ops.md)\n");
  writeFileSync(join(path, "ops.md"), "# Turbine operations\nVersion: 2.1\nStatus: Current\n\nOpen turbine valves carefully.\n");
  local = { name: "company-docs", type: "local", path, index: join(path, "README.md"), urls: [] };
  writeFileSync(join(project, "package.json"), JSON.stringify({ name: "fixture", dependencies: { "company-docs": "1.0.0" } }));
  // This posting belongs to a different project's same-name HTTPS library.
  indexCachedDocument(local.name, remoteUrl, "# Remote\n\nREMOTEPOSTINGCANARY public documentation.");
  expect(readIndex().libraries.get(local.name)?.url).toBe(remoteUrl);
});
afterEach(() => {
  resetAutowarm();
  resetSearchIndexMemo();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(project, { recursive: true, force: true });
});

function sharedIndex(): string {
  return readFileSync(join(cache, "index.json"), "utf8");
}
function expectRemotePosting(before: string): void {
  expect(sharedIndex()).toBe(before);
  expect(readIndex().libraries.get(local.name)?.url).toBe(remoteUrl);
  expect(network).not.toHaveBeenCalled();
}

it.each<WarmOptions>([
  {}, { offline: true }, { force: true }, { offline: true, force: true },
  { registryLookups: false }, { stopped: () => true },
])("runWarm checks live local availability and preserves shared HTTPS postings with options %j", async (opts) => {
  const before = sharedIndex();
  const cacheBefore = readdirSync(cache).sort();
  const report = await runWarm(registry(), { dir: project, ...opts });
  expect(report.dependencies[0]).toMatchObject({ name: local.name, library: local.name, status: "already fresh" });
  expect(report.dependencies[0]!.url).toBeUndefined();
  expect(report.dependencies[0]!.note).toContain("local live checkout; 2 eligible documents available");
  expect(report.dependencies[0]!.note).toContain("local sources serve the current checkout without matching version pins");
  expect(formatWarmTable(report, { modelVisible: true })).toContain("local live checkout available; no network access required");
  expect(warmExitCode(report)).toBe(0);
  if (opts.offline) expect(readdirSync(cache).sort()).toEqual(cacheBefore);
  expectRemotePosting(before);
});

it.each([false, true])("runWarm reports unavailable local sources accurately, offline=%s", async (offline) => {
  const before = sharedIndex();
  rmSync(local.index!);
  const report = await runWarm(registry(), { dir: project, offline });
  expect(report.dependencies[0]).toMatchObject({ name: local.name, library: local.name, status: "unreachable" });
  expect(report.dependencies[0]!.url).toBeUndefined();
  expect(report.dependencies[0]!.note).toContain("local source unavailable");
  const model = formatWarmTable(report, { modelVisible: true });
  expect(model).toContain("local source unavailable");
  expect(model).not.toContain("check connectivity");
  expect(warmExitCode(report)).toBe(1);
  expectRemotePosting(before);
});

it.each(["all", "project"] as const)("startAutowarm validates local sources without fetches or consent and preserves HTTPS postings, scope=%s", async (kind) => {
  const before = sharedIndex();
  const fetchDoc = vi.fn(() => { throw new Error("Local availability must bypass HTTPS fetch helpers"); });
  const warn = vi.fn();
  const summary = await startAutowarm(registry(), {
    scope: kind === "all" ? { kind: "all" } : { kind: "project", cwd: () => project, home: join(project, "different-home"), mayResolve: () => false },
    fetchDoc, warn,
  });
  expect(summary).toEqual({ attempted: 1, cached: 1, failed: [], aborted: 0 });
  expect(fetchDoc).not.toHaveBeenCalled();
  expect(warn.mock.calls.flat().join("\n")).toContain("1/1 local checkouts available; no network used for local sources");
  expectRemotePosting(before);
});

it("startAutowarm refuses missing local sources without substituting a shared cached document", async () => {
  const before = sharedIndex();
  rmSync(local.path!, { recursive: true });
  const fetchDoc = vi.fn(() => { throw new Error("No network fallback for a missing local source"); });
  const warn = vi.fn();
  const summary = await startAutowarm(registry(), { fetchDoc, warn });
  expect(summary).toEqual({ attempted: 1, cached: 0, failed: [local.name], aborted: 0 });
  expect(fetchDoc).not.toHaveBeenCalled();
  const warning = warn.mock.calls.flat().join("\n");
  expect(warning).toContain("0/1 local checkouts available");
  expect(warning).toContain("local source unavailable; no stale copy was served");
  expect(warning).not.toContain(project);
  expectRemotePosting(before);
});
