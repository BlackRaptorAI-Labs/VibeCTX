import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { writeCache } from "../src/cache.js";
import { readConsent, saveConsent } from "../src/consent.js";
import type { Registry } from "../src/registry.js";
import { resetAutowarm, resetBackgroundResolutionWindow } from "../src/autowarm.js";
import { resetResolutionWindow } from "../src/resolve.js";
import { resetFullRefreshWindow } from "../src/refresh.js";
import { startServer } from "../src/server.js";
import { dispatchCli } from "../src/cli.js";
import { loadRegistry } from "../src/registry.js";
import { consentHostname, isRegistryHost } from "../src/fetcher.js";
import { stubPublicDns } from "./helpers/public-dns.js";

/**
 * What each answer to the consent question does, end to end through the real server.
 * Only an explicit Allow or Decline is saved. Cancel, timeout, an unreadable answer, or a
 * client that cannot ask save nothing. A client that cannot ask still fetches public docs,
 * with a disclosure in every new process, but no package or dependency name goes to npm or
 * PyPI until consent is `allowed`. `fetch` is stubbed so every request is counted, never sent.
 */
const REACT_URL = "https://react.dev/llms-full.txt";
const PRIVATE = "@acme-private-zz9/billing-core";
const registry = (): Registry => ({
  entries: new Map([
    ["react", { name: "react", urls: [REACT_URL] }],
    ["zz-known", { name: "zz-known", urls: ["https://zz-known.example.com/llms.txt"], resolved: { source: "npm", resolvedAt: "2026-09-01T00:00:00.000Z", metadataUrl: "https://registry.npmjs.org/zz-known/latest" } }],
  ]),
});

let cache: string;
let project: string;
let fetched: string[];
let onFetch: ((url: string) => void) | undefined;
beforeEach(() => {
  cache = mkdtempSync(join(tmpdir(), "vibectx-consent-answers-cache-"));
  project = mkdtempSync(join(tmpdir(), "vibectx-consent-answers-proj-"));
  process.env.VIBECTX_CACHE_DIR = cache;
  resetAutowarm();
  resetResolutionWindow();
  resetBackgroundResolutionWindow();
  resetFullRefreshWindow();
  stubPublicDns();
  fetched = [];
  onFetch = undefined;
  writeFileSync(join(project, "package.json"), JSON.stringify({ name: "app", dependencies: { react: "19.0.0", [PRIVATE]: "1.2.3" } }));
  vi.spyOn(process, "cwd").mockReturnValue(project);
  vi.stubGlobal("fetch", vi.fn(async (url: unknown) => {
    const u = String(url);
    fetched.push(u);
    onFetch?.(u);
    if (u.startsWith("https://registry.npmjs.org/")) return new Response(JSON.stringify({ homepage: "https://zz-known.example.com" }), { status: 200, headers: { "content-type": "application/json" } });
    if (u.startsWith("https://pypi.org/") || u.includes("://missing-")) return new Response("not found", { status: 404 });
    return new Response(`# doc for ${u}\n\n## Hooks\n\nuseState`, { status: 200, headers: { "content-type": "text/plain" } });
  }));
});
afterEach(() => {
  delete process.env.VIBECTX_CACHE_DIR;
  rmSync(cache, { recursive: true, force: true });
  rmSync(project, { recursive: true, force: true });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const registryRequests = () => fetched.filter((u) => u.startsWith("https://registry.npmjs.org/") || u.startsWith("https://pypi.org/"));
const consentFile = () => join(cache, "consent.json");

type Answer = "allow" | "decline" | "cancel" | "hang" | "malformed" | "empty" | "none";

async function connect(answer: Answer, opts: { consentTimeoutMs?: number; reg?: Registry; env?: NodeJS.ProcessEnv } = {}) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const warnings: string[] = [];
  const started = await startServer(opts.reg ?? registry(), serverTransport, {
    env: opts.env ?? { VIBECTX_NO_AUTOWARM: "1" },
    consentTimeoutMs: opts.consentTimeoutMs,
    warn: (line) => warnings.push(line),
  });
  const client = answer === "none"
    ? new Client({ name: "no-prompt-client", version: "0" })
    : new Client({ name: "prompt-client", version: "0" }, { capabilities: { elicitation: {} } });
  /** How many requests had been made when the question was shown: proves nothing left first. */
  const fetchedWhenAsked: number[] = [];
  const elicitation = vi.fn(async () => {
    fetchedWhenAsked.push(fetched.length);
    if (answer === "hang") return new Promise<{ action: "cancel" }>(() => {});
    if (answer === "cancel") return { action: "cancel" as const };
    if (answer === "decline") return { action: "decline" as const };
    if (answer === "malformed") return { action: "accept" as const, content: { allow: "yes" as unknown as boolean } };
    if (answer === "empty") return { action: "accept" as const, content: {} };
    return { action: "accept" as const, content: { allow: true } };
  });
  if (answer !== "none") client.setRequestHandler(ElicitRequestSchema, elicitation);
  await client.connect(clientTransport);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = (await client.callTool({ name, arguments: args })) as { content: { text: string }[] };
    return result.content[0]!.text;
  };
  return { client, started, call, elicitation, warnings, fetchedWhenAsked };
}

describe("an unanswered consent question means not now: cache-only, nothing saved, asked again", () => {
  const cases: { answer: Answer; timeout?: number; label: string }[] = [
    { answer: "cancel", label: "cancel" },
    { answer: "hang", timeout: 25, label: "timeout (the test timeout option)" },
    { answer: "malformed", label: "malformed answer" },
    { answer: "empty", label: "accept with no allow field" },
  ];
  for (const { answer, timeout, label } of cases) {
    it(`${label}: zero network and zero registry requests, no consent.json, and every network call asks again`, async () => {
      writeCache("react", REACT_URL, "# React cached\n\n## Hooks\n\nuseState");
      const s = await connect(answer, { consentTimeoutMs: timeout });
      try {
        const docs = await s.call("get_docs", { library: PRIVATE });
        const resolved = await s.call("resolve_library", { name: "zz-private-thing" });
        const warmed = await s.call("warm_project");
        const cached = await s.call("get_docs", { library: "react" });
        for (const reply of [docs, resolved, warmed, cached]) {
          expect(reply).toContain("Network access was not granted");
          expect(reply).toContain("nothing was saved");
          expect(reply).toContain("vibectx consent allow");
          expect(reply).not.toContain("Network access disclosure");
        }
        expect(cached).toContain("# React cached");
        expect(fetched).toEqual([]);
        expect(registryRequests()).toEqual([]);
        expect(existsSync(consentFile())).toBe(false);
        expect(s.elicitation).toHaveBeenCalledTimes(4);
        expect(s.started.updateCheck).toBeUndefined();
      } finally {
        await s.client.close();
      }
      const next = await connect("allow");
      try {
        await next.call("get_docs", { library: "react" });
        expect(next.elicitation).toHaveBeenCalledTimes(1);
        expect(readConsent()).toMatchObject({ network: "allowed", via: "elicitation" });
      } finally {
        await next.client.close();
      }
    });
  }
});

describe("a client that cannot ask: public docs with a disclosure, never package names to registries", () => {
  it("fetches public docs, sends no name to npm or PyPI, names what was skipped and the allow command, and saves nothing", async () => {
    const s = await connect("none");
    try {
      const docs = await s.call("get_docs", { library: "react" });
      expect(docs).toContain("doc for https://react.dev/llms-full.txt");
      expect(fetched).toContain(REACT_URL);

      const unknown = await s.call("get_docs", { library: PRIVATE });
      const resolved = await s.call("resolve_library", { name: "zz-private-thing" });
      const warmed = await s.call("warm_project");
      const versioned = await s.call("get_docs", { library: "zz-known", version: "2.0.0" });
      const refreshed = await s.call("refresh", { library: "zz-known" });
      expect(unknown).toContain(PRIVATE);
      expect(resolved).toContain("zz-private-thing");
      expect(warmed).toContain(PRIVATE);
      for (const reply of [unknown, resolved, warmed, versioned, refreshed]) {
        expect(reply).toContain("not looked up on npm/PyPI");
        expect(reply).toContain("vibectx consent allow");
      }
      expect(registryRequests()).toEqual([]);
      expect(existsSync(consentFile())).toBe(false);
      expect(s.started.updateCheck).toBeUndefined();
    } finally {
      await s.client.close();
    }
  });

  it("resolve_library still answers for a built-in name, which needs no registry request", async () => {
    const s = await connect("none");
    try {
      const reply = await s.call("resolve_library", { name: "react" });
      expect(reply).toContain("already in the registry");
      expect(reply).not.toContain("not looked up on npm/PyPI");
      expect(fetched).toEqual([]);
    } finally {
      await s.client.close();
    }
  });

  it("shows the disclosure on the first network call of every process, and writes it to stderr once per process", async () => {
    for (let processRun = 1; processRun <= 2; processRun++) {
      const s = await connect("none");
      try {
        const first = await s.call("get_docs", { library: "react" });
        const second = await s.call("get_docs", { library: "react" });
        expect(first.startsWith("Network access disclosure:"), `process ${processRun}`).toBe(true);
        expect(first).toContain("cannot show");
        expect(first).toContain("vibectx consent allow");
        expect(second).not.toContain("Network access disclosure:");
        const shown = s.warnings.filter((line) => line.includes("Network access disclosure:"));
        expect(shown, `process ${processRun}`).toHaveLength(1);
        expect(shown[0]).toContain("vibectx consent allow");
        expect(existsSync(consentFile())).toBe(false);
      } finally {
        await s.client.close();
      }
    }
  });
});

describe("only an explicit answer is saved", () => {
  it("Allow saves allowed; an unknown name may then reach the registry; the next process does not ask", async () => {
    const s = await connect("allow");
    try {
      await s.call("get_docs", { library: "zz-private-thing" });
      expect(s.fetchedWhenAsked).toEqual([0]);
      expect(registryRequests().length).toBeGreaterThan(0);
      expect(readConsent()).toMatchObject({ schemaVersion: 1, network: "allowed", via: "elicitation" });
    } finally {
      await s.client.close();
    }
    const next = await connect("decline");
    try {
      await next.call("get_docs", { library: "react" });
      expect(next.elicitation).not.toHaveBeenCalled();
    } finally {
      await next.client.close();
    }
  });

  it("Decline saves declined with zero requests; the next process does not ask", async () => {
    const s = await connect("decline");
    try {
      expect(await s.call("get_docs", { library: PRIVATE })).toContain("Network access was declined");
      expect(await s.call("warm_project")).toContain("Network access was declined");
      expect(fetched).toEqual([]);
      expect(readConsent()).toMatchObject({ schemaVersion: 1, network: "declined", via: "elicitation" });
    } finally {
      await s.client.close();
    }
    const next = await connect("allow");
    try {
      await next.call("get_docs", { library: "react" });
      expect(next.elicitation).not.toHaveBeenCalled();
      expect(fetched).toEqual([]);
    } finally {
      await next.client.close();
    }
  });
});

describe("upgrade from 0.3.1: a saved \"disclosed\" is no answer; explicit answers are kept", () => {
  const legacy = (network: string, via: string) =>
    JSON.stringify({ schemaVersion: 1, network, decidedAt: "2026-10-01T12:00:00.000Z", via });

  for (const via of ["fallback", "cli"]) {
    it(`"disclosed" via ${via}: a client that can ask is asked before any request, and Cancel leaves the old file untouched`, async () => {
      writeFileSync(consentFile(), legacy("disclosed", via), { mode: 0o600 });
      expect(readConsent()).toBeUndefined();
      const s = await connect("cancel");
      try {
        expect(await s.call("get_docs", { library: PRIVATE })).toContain("Network access was not granted");
        expect(s.elicitation).toHaveBeenCalledTimes(1);
        expect(fetched).toEqual([]);
        expect(readFileSync(consentFile(), "utf8")).toBe(legacy("disclosed", via));
      } finally {
        await s.client.close();
      }
    });

    it(`"disclosed" via ${via}: a client that cannot ask gets the disclosure and no registry request`, async () => {
      writeFileSync(consentFile(), legacy("disclosed", via), { mode: 0o600 });
      const s = await connect("none");
      try {
        expect(await s.call("get_docs", { library: "react" })).toContain("Network access disclosure:");
        expect(await s.call("get_docs", { library: PRIVATE })).toContain("vibectx consent allow");
        expect(registryRequests()).toEqual([]);
        expect(s.started.updateCheck).toBeUndefined();
      } finally {
        await s.client.close();
      }
    });
  }

  it("an explicit \"allowed\" from 0.3.1 is kept: no question, registry lookups allowed", async () => {
    writeFileSync(consentFile(), legacy("allowed", "elicitation"), { mode: 0o600 });
    const s = await connect("decline");
    try {
      await s.call("get_docs", { library: "zz-private-thing" });
      expect(s.elicitation).not.toHaveBeenCalled();
      expect(registryRequests().length).toBeGreaterThan(0);
      expect(readFileSync(consentFile(), "utf8")).toBe(legacy("allowed", "elicitation"));
    } finally {
      await s.client.close();
    }
  });

  it("an explicit \"declined\" from 0.3.1 is kept: no question, zero requests", async () => {
    writeFileSync(consentFile(), legacy("declined", "cli"), { mode: 0o600 });
    const s = await connect("allow");
    try {
      expect(await s.call("get_docs", { library: "react" })).toContain("Network access was declined");
      expect(s.elicitation).not.toHaveBeenCalled();
      expect(fetched).toEqual([]);
    } finally {
      await s.client.close();
    }
  });
});

describe("consent.json field checks: a record with a bad value, via or decidedAt is no answer", () => {
  const record = (fields: Record<string, unknown>) => JSON.stringify({ schemaVersion: 1, network: "allowed", via: "cli", decidedAt: "2026-10-01T12:00:00.000Z", ...fields });
  const bad: [string, Record<string, unknown>][] = [
    ["an unknown network value", { network: "bogus" }],
    ["an unknown via", { via: "other" }],
    ["a decidedAt over 64 characters", { decidedAt: "x".repeat(65) }],
    ["a decidedAt that is not a string", { decidedAt: 20261001 }],
  ];
  for (const [label, fields] of bad) {
    it(`${label}: read as no answer, and the question is shown before any request`, async () => {
      writeFileSync(consentFile(), record(fields), { mode: 0o600 });
      expect(readConsent()).toBeUndefined();
      const s = await connect("decline");
      try {
        await s.call("get_docs", { library: "react" });
        expect(s.elicitation).toHaveBeenCalledTimes(1);
        expect(s.fetchedWhenAsked).toEqual([0]);
        expect(fetched).toEqual([]);
      } finally {
        await s.client.close();
      }
    });
  }

  it("a decidedAt of exactly 64 characters is still a valid answer", () => {
    writeFileSync(consentFile(), record({ decidedAt: "x".repeat(64) }), { mode: 0o600 });
    expect(readConsent()).toMatchObject({ network: "allowed", via: "cli" });
  });
});

describe("a decline stops work that is already running, before its next request", () => {
  const many = (): Registry => {
    const reg: Registry = { entries: new Map() };
    for (let i = 0; i < 6; i++) reg.entries.set(`lib${i}`, { name: `lib${i}`, urls: [`https://lib${i}.example.com/llms.txt`] });
    return reg;
  };
  const denyOnFirstFetch = () => {
    onFetch = () => {
      onFetch = undefined;
      saveConsent("declined", "cli"); // what `vibectx consent deny` writes, arriving mid-run
    };
  };

  it("refresh of every library", async () => {
    saveConsent("allowed", "cli");
    const s = await connect("allow", { reg: many() });
    try {
      denyOnFirstFetch();
      const reply = await s.call("refresh");
      expect(fetched).toHaveLength(1);
      expect(reply).toContain("declined");
    } finally {
      await s.client.close();
    }
  });

  it("warm_project", async () => {
    saveConsent("allowed", "cli");
    writeFileSync(join(project, "package.json"), JSON.stringify({ name: "app", dependencies: Object.fromEntries([0, 1, 2, 3, 4, 5].map((i) => [`lib${i}`, "1.0.0"])) }));
    const s = await connect("allow", { reg: many() });
    try {
      denyOnFirstFetch();
      const reply = await s.call("warm_project");
      expect(fetched).toHaveLength(1);
      expect(reply).toContain("declined");
    } finally {
      await s.client.close();
    }
  });

  it("background revalidation: the next candidate URL of the same library is not requested", async () => {
    saveConsent("allowed", "cli");
    writeCache("react", REACT_URL, "# React cached");
    const reg = registry();
    reg.entries.set("multi", { name: "multi", urls: ["https://missing-multi.example.com/llms.txt", "https://multi-b.example.com/llms.txt"] });
    writeFileSync(join(project, "package.json"), JSON.stringify({ name: "app", dependencies: { multi: "1.0.0" } }));
    const s = await connect("allow", { reg, env: {} });
    try {
      onFetch = (u) => {
        if (u.includes("missing-multi")) { onFetch = undefined; saveConsent("declined", "cli"); }
      };
      await s.call("get_docs", { library: "react" }); // goes online and starts background revalidation
      await s.started.autowarm;
      expect(fetched).toContain("https://missing-multi.example.com/llms.txt");
      expect(fetched).not.toContain("https://multi-b.example.com/llms.txt");
    } finally {
      await s.client.close();
    }
  });

  it("background revalidation of cached docs: after a decline, no further request of any kind", async () => {
    saveConsent("allowed", "cli");
    // Four cached copies, every one due for revalidation (TTL 0), plus an unknown dependency
    // that would otherwise be looked up on npm. Two revalidations start together.
    const reg: Registry = { entries: new Map() };
    for (let i = 0; i < 4; i++) {
      const url = `https://reval${i}.example.com/llms.txt`;
      reg.entries.set(`reval${i}`, { name: `reval${i}`, urls: [url, `https://reval${i}-b.example.com/llms.txt`], ttlHours: 0 });
      writeCache(`reval${i}`, url, `# reval${i} cached`, `"etag-${i}"`);
    }
    reg.entries.set("react", { name: "react", urls: [REACT_URL] });
    writeCache("react", REACT_URL, "# React cached");
    writeFileSync(join(project, "package.json"), JSON.stringify({ name: "app", dependencies: { reval0: "1.0.0", reval1: "1.0.0", reval2: "1.0.0", reval3: "1.0.0", [PRIVATE]: "1.2.3" } }));
    const s = await connect("allow", { reg, env: {} });
    try {
      onFetch = (u) => {
        if (u.startsWith("https://reval")) { onFetch = undefined; saveConsent("declined", "cli"); }
      };
      await s.call("get_docs", { library: "react" }); // online; starts background revalidation
      await s.started.autowarm;
      const background = fetched.filter((u) => u !== REACT_URL);
      expect(background).toHaveLength(1);
      expect(background[0]).toMatch(/^https:\/\/reval\d\.example\.com\/llms\.txt$/);
      expect(s.warnings.join("")).toContain("not started (consent revoked)");
      expect(registryRequests()).toEqual([]);
    } finally {
      await s.client.close();
    }
  });

  it("doctor of every library", async () => {
    saveConsent("allowed", "cli");
    const s = await connect("allow", { reg: many() });
    try {
      denyOnFirstFetch();
      const reply = await s.call("doctor");
      expect(fetched).toHaveLength(1);
      expect(reply).toContain("declined");
    } finally {
      await s.client.close();
    }
  });
});

describe("the CLI saves only an explicit allow or deny", () => {
  const io = () => {
    const out: string[] = [];
    const err: string[] = [];
    return { out, err, stdout: (s: string) => { out.push(s); }, stderr: (s: string) => { err.push(s); } };
  };
  // No user or project config from the machine running the suite.
  beforeEach(() => {
    vi.stubEnv("HOME", join(cache, "home"));
    vi.stubEnv("XDG_CONFIG_HOME", join(cache, "xdg"));
    vi.stubEnv("VIBECTX_CONFIG", "");
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it("no saved answer: resolve and warm proceed, may reach the registry, show the notice, and save nothing", async () => {
    const resolved = io();
    await dispatchCli(["node", "dist/index.js", "resolve", "zz-private-thing"], resolved);
    const warmed = io();
    await dispatchCli(["node", "dist/index.js", "warm", project], warmed);
    for (const run of [resolved, warmed]) expect(run.err.join("")).toContain("Network access disclosure:");
    expect(registryRequests()).toContain("https://registry.npmjs.org/zz-private-thing/latest");
    expect(registryRequests().some((u) => u.includes("acme-private-zz9"))).toBe(true);
    expect(existsSync(consentFile())).toBe(false);
  });

  it("saved declined: resolve sends no name to npm/PyPI and says what was skipped and how to change it, in one line", async () => {
    saveConsent("declined", "cli");
    const run = io();
    const code = await dispatchCli(["node", "dist/index.js", "resolve", "zz-private-thing"], run);
    expect(code).toBe(1);
    expect(fetched).toEqual([]);
    const lines = run.err.join("").trimEnd().split("\n");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("zz-private-thing");
    expect(lines[0]).toContain("declined");
    expect(lines[0]).toContain("vibectx consent allow");
    expect(readConsent()).toMatchObject({ network: "declined", via: "cli" });
  });

  it("saved declined: warm still fetches public docs but sends no dependency name to npm/PyPI, in one line", async () => {
    saveConsent("declined", "cli");
    const run = io();
    await dispatchCli(["node", "dist/index.js", "warm", project], run);
    expect(registryRequests()).toEqual([]);
    expect(fetched.some((u) => u.startsWith("https://react.dev/"))).toBe(true); // the built-in react entry's public docs
    const lines = run.err.join("").trimEnd().split("\n");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(PRIVATE);
    expect(lines[0]).toContain("vibectx consent allow");
    expect(readConsent()).toMatchObject({ network: "declined", via: "cli" });
  });

  it("saved declined: resolve for a built-in name still answers without any request", async () => {
    saveConsent("declined", "cli");
    const run = io();
    expect(await dispatchCli(["node", "dist/index.js", "resolve", "react"], run)).toBe(0);
    expect(run.out.join("")).toContain("already in the registry");
    expect(fetched).toEqual([]);
  });

  it("an online CLI command with no stored answer discloses every time and saves nothing", async () => {
    for (let run = 0; run < 2; run++) {
      const out = io();
      await dispatchCli(["node", "dist/index.js", "doctor", "--library", "unknown"], out);
      expect(out.err.join(""), `run ${run}`).toContain("Network access disclosure:");
      expect(existsSync(consentFile()), `run ${run}`).toBe(false);
    }
  });
});

describe("a registry host in any spelling gets no package name without Allow", () => {
  // Every entry names its own package in its URL, so a sent name is visible in `fetched`.
  // `allowInternalHosts` lets the trailing-dot spellings past the config's own URL check.
  const spelled = [
    { name: "zz-spelled-npm-dot", url: "https://registry.npmjs.org./zz-spelled-npm-dot/latest", allowInternalHosts: true },
    { name: "zz-spelled-pypi-dot", url: "https://pypi.org./pypi/zz-spelled-pypi-dot/json", allowInternalHosts: true },
    { name: "zz-spelled-npm-case", url: "https://REGISTRY.NpmJs.ORG/zz-spelled-npm-case/latest", allowInternalHosts: true },
    { name: "zz-spelled-pypi-case", url: "https://PyPI.Org./pypi/zz-spelled-pypi-case/json", allowInternalHosts: true },
    { name: "zz-spelled-npm-plain", url: "https://registry.npmjs.org/zz-spelled-npm-plain/latest" },
    { name: "zz-spelled-pypi-plain", url: "https://pypi.org/pypi/zz-spelled-pypi-plain/json" },
    { name: "zz-spelled-npm-com", url: "https://registry.npmjs.com/zz-spelled-npm-com/latest" },
    { name: "zz-spelled-yarn", url: "https://registry.yarnpkg.com/zz-spelled-yarn/latest" },
    { name: "zz-spelled-npm-page", url: "https://www.npmjs.com/package/zz-spelled-npm-page" },
    { name: "zz-spelled-pypi-legacy", url: "https://pypi.python.org/pypi/zz-spelled-pypi-legacy/json" },
    { name: "zz-spelled-pypi-files", url: "https://files.pythonhosted.org/packages/zz-spelled-pypi-files/" },
    { name: "zz-spelled-testpypi-files", url: "https://test-files.pythonhosted.org/packages/zz-spelled-testpypi-files/" },
    { name: "zz-spelled-testpypi-alias", url: "https://testpypi.python.org/pypi/zz-spelled-testpypi-alias/json" },
    { name: "zz-spelled-testpypi-io", url: "https://test.pypi.io/pypi/zz-spelled-testpypi-io/json" },
    { name: "zz-spelled-hosted-docs", url: "https://pythonhosted.org/zz-spelled-hosted-docs/" },
    { name: "zz-spelled-packages-docs", url: "https://packages.python.org/zz-spelled-packages-docs/" },
    { name: "zz-spelled-cheeseshop", url: "https://cheeseshop.python.org/pypi/zz-spelled-cheeseshop/json" },
    { name: "zz-spelled-inspect-main", url: "https://inspector.pypi.io/project/zz-spelled-inspect-main/" },
    { name: "zz-spelled-inspect-region", url: "https://inspector.us-east-2.pypi.io/project/zz-spelled-inspect-region/" },
    { name: "zz-spelled-inspect-ingress", url: "https://inspector.ingress.us-east-2.pypi.io/project/zz-spelled-inspect-ingress/" },
    { name: "zz-spelled-inspect-backend", url: "https://pypi-inspector-inspector-442c9b3d-web.hosted.pypi.io/project/zz-spelled-inspect-backend/" },
    { name: "zz-spelled-conveyor-region", url: "https://conveyor.us-east-2.pypi.io/zz-spelled-conveyor-region/" },
    { name: "zz-spelled-conveyor-ingress", url: "https://conveyor.ingress.us-east-2.pypi.io/zz-spelled-conveyor-ingress/" },
    { name: "zz-spelled-conveyor-web", url: "https://pypa-pypi-conveyor-57b33cba-web.hosted.pypi.io/zz-spelled-conveyor-web/" },
    { name: "zz-spelled-conveyor-default", url: "https://pypa-default-pypi-conveyor-50e6d72e-web.hosted.pypi.io/zz-spelled-conveyor-default/" },
  ];
  const CONTROL = "https://docs-control.example.com/llms.txt";
  const sentNames = () => fetched.filter((u) => u.includes("zz-spelled-"));
  const writeConfig = (): string => {
    const path = join(project, "vibectx.config.json");
    writeFileSync(path, JSON.stringify({
      libraries: [
        ...spelled.map(({ name, url, allowInternalHosts }) => ({ name, urls: [url], ...(allowInternalHosts ? { allowInternalHosts } : {}) })),
        { name: "zz-public-control", urls: [CONTROL] },
      ],
    }));
    return path;
  };
  const io = () => {
    const err: string[] = [];
    return { err, stdout: () => {}, stderr: (s: string) => { err.push(s); } };
  };
  beforeEach(() => {
    vi.stubEnv("HOME", join(cache, "home"));
    vi.stubEnv("XDG_CONFIG_HOME", join(cache, "xdg"));
    vi.stubEnv("VIBECTX_CONFIG", "");
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it("one normalized spelling: lowercase, IDNA form, one trailing dot removed", () => {
    // Raw strings, not URL-parsed: the URL parser already lowercases, so this proves the
    // comparison itself does not depend on it.
    for (const raw of ["REGISTRY.NPMJS.ORG", "Registry.Npmjs.Org.", "\uff52egistry.npmjs.org", "PyPI.org.", "files.pythonhosted.org"]) {
      expect(isRegistryHost(raw), raw).toBe(true);
    }
    expect(consentHostname("B\u00fccher.Example.")).toBe("xn--bcher-kva.example");
    for (const other of ["docs.npmjs.com", "registry.npmjs.org.evil.example", "npmjs.org.example", "react.dev"]) {
      expect(isRegistryHost(other), other).toBe(false);
    }
    expect(isRegistryHost("docs.python.org"), "public Python docs take no package name").toBe(false);
  });

  async function mcpGetDocs(answer: Answer): Promise<void> {
    const s = await connect(answer, { reg: loadRegistry(writeConfig()) });
    try {
      for (const { name } of spelled) await s.call("get_docs", { library: name });
      await s.call("get_docs", { library: "zz-public-control" });
    } finally {
      await s.client.close();
    }
  }

  it("MCP client that cannot ask, no saved answer: zero requests to any spelling, public docs still fetched", async () => {
    await mcpGetDocs("none");
    expect(sentNames()).toEqual([]);
    expect(fetched).toContain(CONTROL);
    expect(existsSync(consentFile())).toBe(false);
  });

  it("MCP saved allowed: every spelling is requested (the same config, so the zero above is not vacuous)", async () => {
    saveConsent("allowed", "cli");
    await mcpGetDocs("none");
    for (const { name } of spelled) expect(sentNames().some((u) => u.includes(`/${name}`)), name).toBe(true);
  });

  it("CLI doctor after a saved decline: zero requests to any spelling, public docs still fetched", async () => {
    saveConsent("declined", "cli");
    const config = writeConfig();
    for (const { name } of [...spelled, { name: "zz-public-control" }]) {
      await dispatchCli(["node", "dist/index.js", "doctor", "--config", config, "--library", name], io());
    }
    expect(sentNames()).toEqual([]);
    expect(fetched).toContain(CONTROL);
    expect(readConsent()).toMatchObject({ network: "declined", via: "cli" });
  });

  it("CLI doctor with no saved answer: the registry spellings are requested, as before", async () => {
    const config = writeConfig();
    for (const { name } of spelled) await dispatchCli(["node", "dist/index.js", "doctor", "--config", config, "--library", name], io());
    for (const { name } of spelled) expect(sentNames().some((u) => u.includes(`/${name}`)), name).toBe(true);
    expect(existsSync(consentFile())).toBe(false);
  });
});
