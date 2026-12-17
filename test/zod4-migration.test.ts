import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer } from "../src/server.js";

it("pins a patched Zod 4 runtime without any older locked copy", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"));
  expect(pkg.version).toBe("0.4.0");
  expect(pkg.dependencies.zod).toBe("4.6.7");
  const copies = Object.entries(lock.packages).filter(([path]) => /(?:^|\/)node_modules\/zod$/.test(path));
  expect(copies.length).toBeGreaterThan(0);
  for (const [, value] of copies) expect((value as { version: string }).version).toBe("4.6.7");
  expect(createRequire(import.meta.url)("zod/package.json").version).toBe("4.6.7");
});

it("rejects an oversized invalid MCP collection with a bounded size error and remains responsive", async () => {
  const fetch = vi.fn(() => { throw new Error("validation must not fetch"); });
  vi.stubGlobal("fetch", fetch);
  const server = buildServer({ entries: new Map() });
  const client = new Client({ name: "zod-migration", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(a);
    await client.connect(b);
    const rejected = await client.callTool({ name: "search", arguments: {
      query: "fixture", libraries: Array(50_000).fill(null),
    } });
    expect(rejected.isError).toBe(true);
    const message = JSON.stringify(rejected.content);
    expect(message).toContain("30");
    expect(message.length).toBeLessThan(2000);
    expect(message).not.toContain("invalid_type");
    expect((await client.listTools()).tools.some((tool) => tool.name === "search")).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    await client.close();
    await server.close();
    vi.unstubAllGlobals();
  }
});
