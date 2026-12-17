import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import * as http from "node:http";
import { createServer as https } from "node:https";
import { createServer as tcp, connect, type Server, type Socket } from "node:net";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// The production build executes in a new Node process so native proxy initialization,
// extra trust roots and runtime changes to the global dispatcher match real startup.
const root = fileURLToPath(new URL("..", import.meta.url));
const fixture = mkdtempSync(join(tmpdir(), "vibectx-final-proxy-"));
const servers: Server[] = [];
const sockets = new Set<Socket>();
let originPort: number, sentinelPort: number, proxyPort: number;
let originHits = 0, directHits = 0;
let policy: "authority" | "reject403" | "reject502" | "auth407" | "cancel" = "authority";
let tunnels: { target: string; host: string | undefined; authenticated: boolean }[] = [];
let activeChild: ChildProcess | undefined;
let cancelledTunnel: Socket | undefined;

function track(socket: Socket): void {
  sockets.add(socket);
  socket.on("error", () => {});
  socket.once("close", () => sockets.delete(socket));
}

async function listen(server: Server): Promise<number> {
  servers.push(server);
  server.on("connection", track);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return (server.address() as { port: number }).port;
}

beforeAll(async () => {
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost", "-keyout", join(fixture, "key.pem"), "-out", join(fixture, "cert.pem")], { stdio: "ignore" });
  originPort = await listen(https({ key: readFileSync(join(fixture, "key.pem")), cert: readFileSync(join(fixture, "cert.pem")) }, (_request, response) => {
    originHits++;
    response.end("checked proxy fixture");
  }));
  sentinelPort = await listen(tcp((socket) => { directHits++; socket.destroy(); }));
  const proxy = http.createServer();
  proxy.on("connect", (request, client, head) => {
    tunnels.push({ target: request.url!, host: request.headers.host, authenticated: typeof request.headers["proxy-authorization"] === "string" });
    if (request.url !== request.headers.host) {
      client.end("HTTP/1.1 400 Authority Mismatch\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    if (policy === "cancel") {
      cancelledTunnel = client;
      activeChild!.send("cancel");
      return;
    }
    if (policy === "auth407" || (request.url!.startsWith("127.0.0.2:") && policy !== "authority")) {
      const status = policy === "auth407" ? "407 Proxy Authentication Required" : policy === "reject403" ? "403 Forbidden" : "502 Bad Gateway";
      client.end(`HTTP/1.1 ${status}\r\nContent-Length: 0\r\n${policy === "auth407" ? 'Proxy-Authenticate: Basic realm="fixture"\r\n' : ""}\r\n`);
      return;
    }
    // This fixture never connects to a caller-selected destination. Only the
    // harmless loopback HTTPS origin receives a successfully established tunnel.
    const upstream = connect(originPort, "127.0.0.1");
    track(upstream);
    upstream.on("error", () => client.destroy());
    client.on("error", () => upstream.destroy());
    upstream.once("connect", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
  });
  proxyPort = await listen(proxy);
}, 15_000);

beforeEach(() => {
  policy = "authority";
  tunnels = [];
  originHits = 0;
  directHits = 0;
  cancelledTunnel = undefined;
});

afterAll(async () => {
  activeChild?.kill();
  for (const socket of sockets) socket.destroy();
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  rmSync(fixture, { recursive: true, force: true });
});

async function run(options: { dynamic?: boolean; installBeforeImport?: boolean; startupOptIn?: boolean; dual?: boolean; credentials?: boolean; socks?: boolean } = {}): Promise<Record<string, unknown>> {
  const proxy = `${options.socks ? "socks5" : "http"}://${options.credentials ? "fixture:fixture@" : ""}127.0.0.1:${proxyPort}`;
  const installNativeProxy = `const {setGlobalProxyFromEnv} = await import('node:http'); setGlobalProxyFromEnv({HTTPS_PROXY:${JSON.stringify(proxy)},NO_PROXY:'localhost'});`;
  const script = `
    ${options.dynamic && options.installBeforeImport ? installNativeProxy : ""}
    const {fetchUrl} = await import(${JSON.stringify(pathToFileURL(join(root, "dist/fetcher.js")).href)});
    ${options.dynamic && !options.installBeforeImport ? installNativeProxy : ""}
    const controller = new AbortController();
    process.on('message', message => { if (message === 'cancel') { controller.abort(); process.send('cancelled'); } });
    let lookups = 0;
    const result = await fetchUrl(${JSON.stringify(`https://localhost:${options.dynamic ? originPort : sentinelPort}/docs`)}, {
      maxBytes:512, strictDns:true, allowInternalHosts:true,
      operationSignal:AbortSignal.any([controller.signal,AbortSignal.timeout(4000)]),
      lookup:async()=>{ lookups++; return ${JSON.stringify(options.dual ? [{ address: "127.0.0.2", family: 4 }, { address: "127.0.0.1", family: 4 }] : [{ address: "127.0.0.1", family: 4 }])}; }
    });
    console.log(JSON.stringify({...result,lookups,aborted:controller.signal.aborted}));
    process.exit(0);
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      env: {
        ...process.env, NODE_OPTIONS: "", NODE_USE_ENV_PROXY: options.dynamic && !options.startupOptIn ? "0" : "1",
        NODE_EXTRA_CA_CERTS: join(fixture, "cert.pem"),
        HTTP_PROXY: options.socks ? proxy : "", http_proxy: options.socks ? proxy : "", HTTPS_PROXY: options.dynamic && !options.startupOptIn ? "" : proxy, https_proxy: options.dynamic && !options.startupOptIn ? "" : proxy,
        ALL_PROXY: "", all_proxy: "", NO_PROXY: "", no_proxy: "",
        VIBECTX_DEBUG: options.socks ? "1" : "0",
      },
    });
    activeChild = child;
    let stdout = "", stderr = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error("Loopback proxy fixture timed out")); }, 7000);
    child.stdout!.on("data", (chunk) => stdout += chunk);
    child.stderr!.on("data", (chunk) => stderr += chunk);
    child.on("message", (message) => {
      if (message === "cancelled") cancelledTunnel?.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n");
    });
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("close", (status) => {
      clearTimeout(timer);
      activeChild = undefined;
      // Older native Undici rejects SOCKS during Node startup, before this
      // fixture can import VibeCTX. That is also a verified zero-connection refusal.
      if (status !== 0 && options.socks && /InvalidArgumentError: Invalid URL protocol/.test(stderr)
        && /at setupHttpProxy/.test(stderr) && /UND_ERR_INVALID_ARG/.test(stderr)) {
        resolve({ status: "native-refused", diagnostic: stderr });
      } else if (status !== 0) reject(new Error(stderr));
      else {
        try { resolve({ ...JSON.parse(stdout), diagnostic: stderr }); }
        catch { reject(new Error(`Invalid fixture response: ${stdout}\n${stderr}`)); }
      }
    });
  });
}

it("honors dynamic native global proxy NO_PROXY installed after the fetcher import", async (context) => {
  if (!("setGlobalProxyFromEnv" in http)) context.skip();
  const result = await run({ dynamic: true });
  expect(result.status, JSON.stringify(result)).toBe("ok");
  expect(result.body).toBe("checked proxy fixture");
  expect(result.lookups).toBe(1);
  expect(tunnels).toEqual([]);
  expect(originHits).toBe(1);
  expect(directHits).toBe(0);
});

it.for([false, true])("preserves a native caller proxy installed before import with its own NO_PROXY (startup opt-in: %s)", async (startupOptIn, context) => {
  if (!("setGlobalProxyFromEnv" in http) || (startupOptIn && !process.allowedNodeEnvironmentFlags.has("--use-env-proxy"))) context.skip();
  const result = await run({ dynamic: true, installBeforeImport: true, startupOptIn });
  expect(result.status, JSON.stringify(result)).toBe("ok");
  expect(result.body).toBe("checked proxy fixture");
  expect(result.lookups).toBe(1);
  // Startup NO_PROXY is empty; the caller-installed policy bypasses localhost.
  expect(tunnels).toEqual([]);
  expect(originHits).toBe(1);
  expect(directHits).toBe(0);
});

it("uses the same checked CONNECT authority for the path and Host header in an owned native environment proxy", async (context) => {
  if (!process.allowedNodeEnvironmentFlags.has("--use-env-proxy")) context.skip();
  const result = await run();
  expect(result.status, JSON.stringify(result)).toBe("ok");
  expect(tunnels).toEqual([{ target: `127.0.0.1:${sentinelPort}`, host: `127.0.0.1:${sentinelPort}`, authenticated: false }]);
  expect(originHits).toBe(1);
  expect(directHits).toBe(0);
});

it.for([403, 502])("tries the next checked address after the first CONNECT returns %s", async (status, context) => {
  if (!process.allowedNodeEnvironmentFlags.has("--use-env-proxy")) context.skip();
  policy = status === 403 ? "reject403" : "reject502";
  const result = await run({ dual: true });
  expect(result.status, JSON.stringify(result)).toBe("ok");
  expect(result.body).toBe("checked proxy fixture");
  expect(result.lookups).toBe(1);
  expect(tunnels.map(({ target }) => target)).toEqual([`127.0.0.2:${sentinelPort}`, `127.0.0.1:${sentinelPort}`]);
  expect(tunnels.every(({ target, host }) => target === host)).toBe(true);
  expect(originHits).toBe(1);
  expect(directHits).toBe(0);
});

it.for([false, true])("does not retry a 407 authentication rejection (credentials supplied: %s)", async (credentials, context) => {
  if (!process.allowedNodeEnvironmentFlags.has("--use-env-proxy")) context.skip();
  policy = "auth407";
  const result = await run({ dual: true, credentials });
  expect(result.status).toBe("miss");
  expect(tunnels).toHaveLength(1);
  expect(tunnels[0]!.target).toBe(`127.0.0.2:${sentinelPort}`);
  expect(tunnels[0]!.authenticated).toBe(credentials);
  expect(originHits).toBe(0);
  expect(directHits).toBe(0);
});

it("does not attempt another checked address when cancelled during the first failing tunnel", async (context) => {
  if (!process.allowedNodeEnvironmentFlags.has("--use-env-proxy")) context.skip();
  policy = "cancel";
  const result = await run({ dual: true });
  expect(result.status).toBe("miss");
  expect(result.aborted).toBe(true);
  expect(tunnels).toHaveLength(1);
  expect(tunnels[0]!.target).toBe(`127.0.0.2:${sentinelPort}`);
  expect(originHits).toBe(0);
  expect(directHits).toBe(0);
});

it("refuses an owned SOCKS environment proxy before any unpinned connection", async (context) => {
  if (!process.allowedNodeEnvironmentFlags.has("--use-env-proxy")) context.skip();
  const result = await run({ socks: true });
  expect(["miss", "native-refused"]).toContain(result.status);
  expect(result.diagnostic).toContain(result.status === "native-refused"
    ? "InvalidArgumentError: Invalid URL protocol" : "Checked environment proxies require HTTP(S)");
  expect(tunnels).toEqual([]);
  expect(originHits).toBe(0);
  expect(directHits).toBe(0);
});
