import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { buildServer } from "../src/server.js";
import { resetCacheRootState } from "../src/cache.js";
import { saveConsent } from "../src/consent.js";
import { loadRegistry } from "../src/registry.js";

// A tools/call that leaves out `arguments` is validated as `{}` by the SDK. A tool whose
// inputs are all optional must then behave exactly as when a client sends `{}`, consent gate
// included; a tool with a required input must still be refused.
let dir: string;
let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(join(os.tmpdir(), "vibectx-omitted-args-")));
  vi.stubEnv("VIBECTX_CACHE_DIR", join(dir, "cache"));
  vi.stubEnv("VIBECTX_NO_LOG", "1");
  vi.stubEnv("VIBECTX_NO_AUTOWARM", "1");
  resetCacheRootState();
  fetchMock = vi.fn(() => { throw new Error("unexpected fetch"); });
  vi.stubGlobal("fetch", fetchMock);
  expect(saveConsent("declined", "cli")).toBe(true);
  // doctor stamps its report with the time; hold the clock so two replies can be compared whole.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-20T12:00:00.000Z"));
});
afterEach(() => {
  vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); resetCacheRootState();
  fs.rmSync(dir, { recursive: true, force: true });
});

async function call(params: { name: string; arguments?: Record<string, unknown> }) {
  const server = buildServer(loadRegistry(undefined));
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "omitted-args-client", version: "1" });
  try {
    await server.connect(a); await client.connect(b);
    // A raw request, so `arguments` is absent from the wire rather than filled in by the client.
    return await client.request({ method: "tools/call", params }, CallToolResultSchema);
  } finally { await client.close(); await server.close(); }
}

it.each(["list_libraries", "refresh", "doctor", "warm_project"])(
  "%s with arguments omitted replies exactly as with arguments {}",
  async (name) => {
    const omitted = await call({ name });
    const empty = await call({ name, arguments: {} });
    expect(omitted.isError ?? false).toBe(false);
    expect(omitted).toEqual(empty);
    expect(fetchMock).not.toHaveBeenCalled();
  },
);

it.each(["refresh", "warm_project"])(
  "%s with arguments omitted still meets the declined consent answer",
  async (name) => {
    const omitted = await call({ name });
    expect(JSON.stringify(omitted)).toContain("Network access was declined; this call is cache-only.");
    expect(fetchMock).not.toHaveBeenCalled();
  },
);

it.each(["resolve_library", "get_docs", "search"])(
  "%s, which has a required input, is still refused when arguments are omitted",
  async (name) => {
    const omitted = await call({ name });
    expect(omitted.isError).toBe(true);
    expect(JSON.stringify(omitted)).toContain("Input validation error");
    expect(omitted).toEqual(await call({ name, arguments: {} }));
    expect(fetchMock).not.toHaveBeenCalled();
  },
);
