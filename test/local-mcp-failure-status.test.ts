import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Registry } from "../src/registry.js";
import { startServer } from "../src/server.js";
import { readActivityEntries } from "../src/activity-log.js";
import { getDocsToolResult, getDocsToolText } from "../src/get-docs.js";
import { refreshToolResult, refreshToolText } from "../src/refresh.js";

let root: string;
let registry: Registry;
const previousEnv = { ...process.env };
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "vibectx-mcp-failures-"));
  mkdirSync(join(root, "docs"));
  writeFileSync(join(root, "docs/README.md"), "# Documentation\n\n[Operations](ops.md)\n");
  writeFileSync(join(root, "docs/ops.md"), "# Operations\nStatus: Current\n\n## Turbine\n\nTurbine valve instructions.\n");
  registry = { entries: new Map([["local-docs", { name: "local-docs", type: "local", urls: [], path: join(root, "docs"), index: join(root, "docs/README.md") }]]) };
  process.env.VIBECTX_CACHE_DIR = join(root, "cache");
  delete process.env.VIBECTX_NO_LOG;
});
afterEach(() => { process.env = { ...previousEnv }; rmSync(root, { recursive: true, force: true }); });

it("retains get_docs and refresh failure flags over MCP and logs each call exactly once", async () => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const started = await startServer(registry, serverTransport, { cwd: root, env: {} });
  const client = new Client({ name: "local-failure-regression", version: "1.0.0" }, { capabilities: {} });
  await client.connect(clientTransport);
  try {
    const call = async (name: string, args: Record<string, unknown>, outcome: string, failed: boolean) => {
      const before = readActivityEntries().length;
      const result = await client.callTool({ name, arguments: { library: "local-docs", ...args } });
      expect(result.isError === true).toBe(failed);
      const entries = readActivityEntries();
      expect(entries).toHaveLength(before + 1);
      expect(entries.at(-1)).toMatchObject({ tool: name, outcome });
      return JSON.stringify(result);
    };
    expect(await call("get_docs", { topic: "turbine" }, "matched", false)).toContain("Turbine valve instructions");
    expect(await call("get_docs", { topic: "zzunmatchedxyz" }, "no-match", false)).toContain("No matching local sections");
    expect(await call("get_docs", { topic: "turbine", maxTokens: 1 }, "refused", true)).toContain("Response budget cannot hold");
    expect(await call("refresh", {}, "matched", false)).toContain("reindexed live checkout");
    unlinkSync(join(root, "docs/README.md"));
    expect(await call("get_docs", { topic: "turbine" }, "refused", true)).toContain("No stale copy was served");
    expect(await call("refresh", {}, "not-cached", true)).toContain("no stale copy was served");
  } finally { await client.close(); await started.closed; }
});

it("keeps text-only helper compatibility and a single activity event per invocation", async () => {
  const args = { library: "local-docs", topic: "turbine", maxTokens: 1 };
  const result = await getDocsToolResult(registry, args);
  expect(result.failed).toBe(true);
  expect(await getDocsToolText(registry, args)).toBe(result.text);
  expect(readActivityEntries()).toHaveLength(2);
  unlinkSync(join(root, "docs/README.md"));
  const refreshed = await refreshToolResult(registry, "local-docs");
  expect(refreshed.failed).toBe(true);
  expect(await refreshToolText(registry, "local-docs")).toBe(refreshed.text);
  expect(readActivityEntries()).toHaveLength(4);
});
