import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivityEntries, recordActivity, toActivityEntry } from "../src/activity-log.js";
import { getDocsToolText } from "../src/get-docs.js";
import { runSearch, searchForDelivery, searchToolResult, searchToolText } from "../src/search.js";
import { runSearchCli } from "../src/cli.js";
import * as localSources from "../src/local-sources.js";
import type { Registry } from "../src/registry.js";

let temporary: string;
let registry: Registry;

beforeEach(() => {
  temporary = mkdtempSync(join(tmpdir(), "vibectx-local-activity-"));
  const path = join(temporary, "docs");
  mkdirSync(path);
  writeFileSync(join(path, "operations.md"), "# Operations\nStatus: Current\n\nTurbine startup instructions.\n");
  vi.stubEnv("VIBECTX_CACHE_DIR", join(temporary, "cache"));
  vi.stubEnv("VIBECTX_NO_LOG", "0");
  registry = { entries: new Map([["company", { name: "company", type: "local", path, urls: [] }]]) };
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(temporary, { recursive: true, force: true });
});

describe("local documentation activity records", () => {
  it("records local get_docs once with the served snapshot revision and trimmed query", async () => {
    const revision = localSources.readLocalLibrary(registry.entries.get("company")!).revision;
    expect(await getDocsToolText(registry, { library: "company", topic: " turbine " })).toContain("Turbine startup");
    expect(readActivityEntries()).toEqual([expect.objectContaining({
      tool: "get_docs", library: "company", query: "turbine", outcome: "matched", contentHash: revision, fresh: true,
    })]);
  });

  it("records listings, no matches and unavailable sources once each", async () => {
    await getDocsToolText(registry, { library: "company" });
    await getDocsToolText(registry, { library: "company", topic: "nonexistentword" });
    rmSync(join(temporary, "docs"), { recursive: true });
    await getDocsToolText(registry, { library: "company", topic: "turbine" });
    expect(readActivityEntries().map((entry) => entry.outcome)).toEqual(["matched", "no-match", "refused"]);
  });

  it("round-trips bounded local and remote hashes while rejecting malformed lengths", () => {
    for (const contentHash of ["a".repeat(16), "b".repeat(64)]) {
      recordActivity({ tool: "get_docs", outcome: "matched", contentHash });
    }
    expect(readActivityEntries().map((entry) => entry.contentHash)).toEqual(["a".repeat(16), "b".repeat(64)]);
    for (const contentHash of ["a".repeat(15), "a".repeat(17), "a".repeat(63), "a".repeat(65), "Z".repeat(64), "a".repeat(16) + "\n", "a".repeat(64) + "\n"]) {
      expect(toActivityEntry({ tool: "get_docs", outcome: "matched", timestamp: new Date().toISOString(), contentHash })?.contentHash).toBeUndefined();
    }
  });

  it.each(["structured", "result", "text", "delivery", "cli", "cli-json"])("records one successful search through the %s API", async (api) => {
    if (api === "structured") expect(runSearch(registry, { query: "turbine" }).groups).toHaveLength(1);
    else if (api === "result") expect(searchToolResult(registry, { query: "turbine" }).text).toContain("Turbine startup");
    else if (api === "delivery") expect(searchForDelivery(registry, { query: "turbine" }).text).toContain("Turbine startup");
    else if (api.startsWith("cli")) {
      const config = join(temporary, "config.json");
      writeFileSync(config, JSON.stringify({ libraries: [...registry.entries.values()].map(({ urls, ...entry }) => entry) }));
      const stdout = vi.fn();
      expect(await runSearchCli(["turbine", "--config", config, ...(api === "cli-json" ? ["--json"] : [])], { stdout, stderr: vi.fn() })).toBe(0);
      expect(stdout.mock.calls[0]![0]).toContain("Turbine startup");
    }
    else expect(searchToolText(registry, { query: "turbine" })).toContain("Turbine startup");
    expect(readActivityEntries()).toEqual([expect.objectContaining({ tool: "search", libraries: ["company"], outcome: "matched" })]);
  });

  it.each(["structured", "result", "text", "delivery", "cli", "cli-json"])("logs groups discarded by final validation truthfully through the %s API", async (api) => {
    const originalRead = localSources.readLocalLibrary;
    vi.spyOn(localSources, "readLocalLibrary").mockImplementation((...args) => {
      const snapshot = originalRead(...args);
      const validate = snapshot.validate;
      let validations = 0;
      return { ...snapshot, validate() {
        // The first validation precedes snippet assembly; the second happens
        // at structured delivery or after text rendering, depending on the API.
        if (++validations > 1) throw new Error("Fixture checkout changed before delivery");
        validate();
      } };
    });
    if (api === "structured") expect(runSearch(registry, { query: "turbine" }).groups).toEqual([]);
    else {
      let text: string;
      if (api.startsWith("cli")) {
        const config = join(temporary, "config.json");
        writeFileSync(config, JSON.stringify({ libraries: [...registry.entries.values()].map(({ urls, ...entry }) => entry) }));
        const stdout = vi.fn();
        expect(await runSearchCli(["turbine", "--config", config, ...(api === "cli-json" ? ["--json"] : [])], { stdout, stderr: vi.fn() })).toBe(1);
        text = stdout.mock.calls[0]![0];
      } else text = api === "delivery" ? searchForDelivery(registry, { query: "turbine" }).text
        : api === "result" ? searchToolResult(registry, { query: "turbine" }).text : searchToolText(registry, { query: "turbine" });
      expect(text).not.toContain("Turbine startup");
      expect(text).toContain("no stale copy was returned");
    }
    const entries = readActivityEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ tool: "search", outcome: "no-match" });
    expect(entries[0]!.libraries).toBeUndefined();
  });
});
