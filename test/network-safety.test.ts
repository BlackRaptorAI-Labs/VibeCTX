import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import dns from "node:dns";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { execFileSync } from "node:child_process";
import { fetch as transportFetch } from "undici";
import { isPrivateIPv6 } from "../src/address-policy.js";
import { fetchUrl, fetchLinkedPage, isRegistryHost, runWithNetworkPermission } from "../src/fetcher.js";
import { loadRegistryFrom } from "../src/registry.js";
import { cleanText } from "../src/text.js";
import { fitRetrievedText, noMatchNote } from "../src/retrieval.js";
import { getDocsDetailed, getDocsToolText } from "../src/get-docs.js";
import { searchToolText } from "../src/search.js";
import { writeCache } from "../src/cache.js";
import { stubPublicDns } from "./helpers/public-dns.js";

const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];
const dirs: string[] = [];
function temporary() { const d = mkdtempSync(join(tmpdir(), "vibectx-safety-")); dirs.push(d); return d; }
afterEach(() => {
  vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("connection address safety", () => {
  it.each(["failure", "empty", "invalid"])("refuses %s DNS answers when strict DNS is enabled", async (kind) => {
    const lookup = async () => {
      if (kind === "failure") throw new Error("DNS unavailable");
      return kind === "empty" ? [] : [{ address: "not-an-ip", family: 4 }];
    };
    const send = vi.fn(async () => new Response("docs"));
    vi.stubGlobal("fetch", send);
    expect((await fetchUrl("https://docs.example.com/a", { maxBytes: 100, lookup, strictDns: true })).status).toBe("refused");
    expect(send).not.toHaveBeenCalled();
  });

  it("refuses a double trailing dot before DNS or a request", async () => {
    const lookup = vi.fn(publicLookup);
    const send = vi.fn(async () => new Response("docs"));
    vi.stubGlobal("fetch", send);
    expect((await fetchUrl("https://registry.npmjs.org../a", { maxBytes: 100, lookup })).status).toBe("refused");
    expect(lookup).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("passes only checked addresses to the real TLS connector and preserves the hostname", async () => {
    vi.stubGlobal("fetch", transportFetch);
    const connections: tls.ConnectionOptions[] = [];
    vi.spyOn(tls, "connect").mockImplementation(((options: tls.ConnectionOptions) => {
      connections.push(options);
      throw new Error("fixture stops before socket creation");
    }) as typeof tls.connect);
    const lookup = vi.fn(publicLookup);
    await fetchUrl("https://docs.example.com/a", { maxBytes: 100, lookup });
    expect(connections).toHaveLength(1);
    const options = connections[0]!;
    expect(options.servername).toBe("docs.example.com");
    expect(options.rejectUnauthorized).not.toBe(false); // native default is verification enabled
    expect(options.host).toBe("93.184.216.34"); // literal checked address: no second hostname lookup
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it("uses the checked address on a real TLS request, with certificate and SNI checks", async () => {
    const dir = temporary(), key = join(dir, "key.pem"), cert = join(dir, "cert.pem");
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"], { stdio: "ignore" });
    const server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (_req, res) => res.end("checked TLS response"));
    let connections = 0;
    const sni: string[] = [];
    server.on("connection", () => connections++);
    server.on("secureConnection", (socket) => sni.push(socket.servername || ""));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const originalConnect = tls.connect;
    vi.spyOn(tls, "connect").mockImplementation(((options: tls.ConnectionOptions) => originalConnect({ ...options, ca: readFileSync(cert) })) as typeof tls.connect);
    const secondLookup = vi.spyOn(dns, "lookup").mockImplementation(((host: string, optionsOrCallback: unknown, maybeCallback?: (...args: unknown[]) => void) => {
      const callback = typeof optionsOrCallback === "function" ? optionsOrCallback : maybeCallback!;
      // Some Node versions look up a literal listen address while starting the second fixture.
      const address = host === "127.0.0.1" ? host : "127.0.0.2";
      if (optionsOrCallback && typeof optionsOrCallback === "object" && "all" in optionsOrCallback && optionsOrCallback.all) {
        callback(null, [{ address, family: 4 }]);
      } else callback(null, address, 4);
    }) as typeof dns.lookup);
    vi.stubGlobal("fetch", transportFetch);
    const lookup = vi.fn(async () => [{ address: "127.0.0.1", family: 4 }]);
    try {
      const port = (server.address() as AddressInfo).port;
      const out = await fetchUrl(`https://localhost:${port}/docs`, { maxBytes: 100, lookup, allowInternalHosts: true });
      expect(out.status).toBe("ok");
      expect(out.body).toBe("checked TLS response");
      expect(connections).toBe(1);
      expect(sni).toEqual(["localhost"]);
      expect(secondLookup).not.toHaveBeenCalled();
      expect(lookup).toHaveBeenCalledTimes(1);
      execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=wrong.example.com", "-addext", "subjectAltName=DNS:wrong.example.com"], { stdio: "ignore" });
      const wrongHostServer = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (_req, res) => res.end("wrong hostname"));
      wrongHostServer.on("connection", () => connections++);
      await new Promise<void>((resolve) => wrongHostServer.listen(0, "127.0.0.1", resolve));
      try {
        const wrongPort = (wrongHostServer.address() as AddressInfo).port;
        const mismatch = await fetchUrl(`https://localhost:${wrongPort}/docs`, { maxBytes: 100, lookup, allowInternalHosts: true });
        expect(mismatch.status).toBe("miss");
        expect(mismatch.failureKind).toBe("network");
        expect(connections).toBe(2);
      } finally {
        wrongHostServer.closeAllConnections();
        await new Promise<void>((resolve) => wrongHostServer.close(() => resolve()));
      }
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("checks each redirect and the markdown retry independently", async () => {
    vi.stubEnv("VIBECTX_CACHE_DIR", temporary());
    const lookup = vi.fn(async (host: string) => [{ address: host === "private.example.com" ? "127.0.0.1" : "93.184.216.34", family: 4 }]);
    const send = vi.fn(async () => new Response(null, { status: 302, headers: { location: "https://private.example.com/a" } }));
    vi.stubGlobal("fetch", send);
    expect((await fetchUrl("https://docs.example.com/a", { maxBytes: 100, lookup })).status).toBe("refused");
    expect(send).toHaveBeenCalledTimes(1);
    send.mockImplementation(async () => new Response("<html>retry", { status: 200 }));
    lookup.mockImplementation(async () => [{ address: lookup.mock.calls.length > 3 ? "127.0.0.1" : "93.184.216.34", family: 4 }]);
    const result = await fetchLinkedPage("fixture", "https://docs.example.com/guide", "https://docs.example.com/index", 168, false, undefined, { lookup });
    expect(result.status).not.toBe("ok");
    expect(send).toHaveBeenCalledTimes(2);
  });
});

describe("compatible network settings", () => {
  it.each(["project", "flag", "env", "user"] as const)("%s settings preserve existing explicit network opt-ins", async (scope) => {
    const d = temporary(), file = join(d, "config.json");
    writeFileSync(file, JSON.stringify({ strictDns: false, libraries: [{ name: "fixture", urls: ["https://docs.example.com/a"], allowInternalHosts: true }] }));
    const reg = loadRegistryFrom({ files: [{ path: file, scope, legacy: false }], notes: [] }, { includeResolved: false, cwd: d, home: d });
    expect(reg.strictDns).toBe(false);
    expect(reg.entries.get("fixture")?.allowInternalHosts).toBe(true);
    expect(reg.config?.notes.join("\n")).not.toContain("must move");
    const send = vi.fn(async () => new Response("explicitly authorized docs"));
    vi.stubGlobal("fetch", send);
    const entry = reg.entries.get("fixture")!;
    expect((await fetchUrl(entry.urls[0]!, { maxBytes: 100, ...entry, lookup: async () => [{ address: "127.0.0.1", family: 4 }] })).status).toBe("ok");
    expect((await fetchUrl(entry.urls[0]!, { maxBytes: 100, ...entry, lookup: async () => { throw new Error("DNS unavailable"); } })).status).toBe("ok");
  });
  it("pins successful lookups without changing the opt-in strict-DNS default", async () => {
    const send = vi.fn(async (_url: unknown, _init?: RequestInit & { dispatcher?: unknown }) => new Response("docs"));
    vi.stubGlobal("fetch", send);
    const lookup = async () => { throw new Error("DNS unavailable"); };
    expect((await fetchUrl("https://docs.example.com/a", { maxBytes: 100, lookup })).status).toBe("ok");
    expect(send.mock.calls[0]?.[1]?.dispatcher).toBeUndefined();
    expect((await fetchUrl("https://docs.example.com/a", { maxBytes: 100, lookup, strictDns: true })).status).toBe("refused");
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe("embedded IPv4 addresses", () => {
  it.each(["::ffff:0:127.0.0.1", "::ffff:0:a00:1", "0:0:0:0:ffff:0:192.168.1.1"])("refuses translated private address %s", (ip) => {
    expect(isPrivateIPv6(ip)).toBe(true);
  });
  it("classifies translated public addresses like IPv4", () => {
    expect(isPrivateIPv6("::ffff:0:8.8.8.8")).toBe(false);
  });
  it.each(["2001:4860::5efe:127.0.0.1", "2001:4860::200:5efe:10.0.0.1"])("refuses private ISATAP address %s", (ip) => {
    expect(isPrivateIPv6(ip)).toBe(true);
  });
  it("keeps public ISATAP public and still refuses private IPv6 prefixes", () => {
    expect(isPrivateIPv6("2001:4860::5efe:8.8.8.8")).toBe(false);
    expect(isPrivateIPv6("fd00::5efe:8.8.8.8")).toBe(true);
  });
});

describe("model-visible text", () => {
  const hostile = "before\x1b]52;c;clipboard\x07\x1b[2Jafter\u2060\u00ad\u034f\ufe0f\u{e0100}\ufffa";
  it("removes entire terminal sequences and default-ignorable characters while keeping document newlines", () => {
    expect(cleanText(hostile)).toBe("beforeafter");
    const fitted = fitRetrievedText(hostile + "\nsecond line", 1000);
    expect(fitted).toContain("beforeafter\nsecond line");
    expect(fitted).not.toMatch(/clipboard|\x1b|\x07|\p{Default_Ignorable_Code_Point}|\ufffa/u);
  });
  it("fences quoted topics instead of allowing them to close a quote frame", () => {
    const note = noMatchNote("sections", 'missing" next statement', "fixture");
    expect(note).toContain("echoed identifier");
    expect(note).not.toContain('match "missing" next statement"');
  });
  it("cleans section, snippet, document-head and search bodies", async () => {
    vi.stubEnv("VIBECTX_CACHE_DIR", temporary());
    const entry = { name: "fixture", urls: ["https://docs.example.com/a"] };
    writeCache(entry.name, entry.urls[0]!, "# Safety\n\n" + hostile + "\n\n```js\n" + hostile + "\n```");
    const reg = { entries: new Map([[entry.name, entry]]) };
    for (const args of [{}, { topic: "Safety" }, { topic: "before", mode: "snippets" as const }]) {
      const out = await getDocsDetailed(entry, { ...args, offline: true, maxTokens: 2000 });
      expect(out.text).not.toMatch(/clipboard|\x1b|\x07|\p{Default_Ignorable_Code_Point}|\ufffa/u);
    }
    expect(await searchToolText(reg, { query: "before", maxTokens: 2000 })).not.toMatch(/clipboard|\x1b|\x07|\p{Default_Ignorable_Code_Point}|\ufffa/u);
    expect(await searchToolText(reg, { query: 'missing" next statement', maxTokens: 2000 })).toContain("echoed identifier");
  });
  it("states a usable budget including the resolution note", async () => {
    vi.stubEnv("VIBECTX_CACHE_DIR", temporary());
    const entry = { name: "fixture", urls: ["https://docs.example.com/a"] };
    writeCache(entry.name, entry.urls[0]!, "# Safety\n\nbody");
    const prefix = "Resolved package. " + "description ".repeat(25);
    const out = await getDocsDetailed(entry, { offline: true, maxTokens: 50 }, prefix);
    expect(out.refused).toBe(true);
    const minimum = Number(/roughly (\d+) or more/.exec(out.text)?.[1]);
    expect(minimum).toBeGreaterThan(Math.ceil(prefix.length / 4));
    const retried = await getDocsDetailed(entry, { offline: true, maxTokens: minimum }, prefix);
    expect(retried.refused).not.toBe(true);
  });
  it("includes the failure offer within the returned budget", async () => {
    vi.stubEnv("VIBECTX_CACHE_DIR", temporary());
    stubPublicDns();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("missing", { status: 404 })));
    const entry = { name: "fixture", urls: ["https://docs.example.com/a"] };
    const reg = { entries: new Map([[entry.name, entry]]) };
    for (const maxTokens of [90, 104, 110, 120]) {
      const out = await getDocsToolText(reg, { library: entry.name, maxTokens });
      expect(out.length).toBeLessThanOrEqual(maxTokens * 4);
    }
  });
});

describe("registry consent suffixes", () => {
  it.each(["new.hosted.pypi.io", "nested.new.hosted.pypi.io", "new.us-east-2.pypi.io", "NEW.US-EAST-2.PYPI.IO."])("requires registry permission for %s", async (host) => {
    expect(isRegistryHost(host)).toBe(true);
    const send = vi.fn(async () => new Response("docs"));
    vi.stubGlobal("fetch", send);
    await runWithNetworkPermission({ network: () => true, registry: () => false }, () => fetchUrl("https://" + host + "/package", { maxBytes: 100, lookup: publicLookup }));
    expect(send).not.toHaveBeenCalled();
  });
  it.each(["docs.python.org", "docs.npmjs.com", "pypi.io", "hosted.pypi.io.evil.example.com", "evilhosted.pypi.io"])("keeps exact and public docs host policy for %s", (host) => {
    expect(isRegistryHost(host)).toBe(host === "pypi.io");
  });
});

describe("consent revoked between requests", () => {
  it("stops redirects already running", async () => {
    let allowed = true;
    const send = vi.fn(async () => { allowed = false; return new Response(null, { status: 302, headers: { location: "/next" } }); });
    vi.stubGlobal("fetch", send);
    await runWithNetworkPermission({ network: () => allowed, registry: () => allowed }, () => fetchUrl("https://docs.example.com/a", { maxBytes: 100, lookup: publicLookup }));
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("stops a markdown retry already running", async () => {
    vi.stubEnv("VIBECTX_CACHE_DIR", temporary());
    let allowed = true;
    const send = vi.fn(async () => { allowed = false; return new Response("<html>retry"); });
    vi.stubGlobal("fetch", send);
    await runWithNetworkPermission({ network: () => allowed, registry: () => allowed }, () => fetchLinkedPage("fixture", "https://docs.example.com/a", "https://docs.example.com/index", 168, false, undefined, { lookup: publicLookup }));
    expect(send).toHaveBeenCalledTimes(1);
  });
});
