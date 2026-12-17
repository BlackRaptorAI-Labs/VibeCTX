import { afterAll, beforeAll, expect, it } from "vitest";
import { createServer as http } from "node:http";
import { createServer as https } from "node:https";
import { createServer as tcp, connect, type Socket, type Server } from "node:net";
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { environmentProxyEnabled } from "../src/checked-dispatcher.js";
const root = fileURLToPath(new URL("..", import.meta.url));
const fixture = mkdtempSync(join(tmpdir(), "vibectx-proxy-test-"));
const servers: Server[] = [];
const sockets = new Set<Socket>();
let originPort: number, directPort: number, proxyPort: number;
let originHits = 0, directHits = 0;
let tunnels: string[] = [];
async function listen(server: Server, host: string): Promise<number> {
  servers.push(server);
  server.on("connection", (socket) => { sockets.add(socket); socket.on("error", () => {}); socket.once("close", () => sockets.delete(socket)); });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, host, resolve); });
  return (server.address() as { port: number }).port;
}
beforeAll(async () => {
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost", "-keyout", join(fixture, "key.pem"), "-out", join(fixture, "cert.pem")], { stdio: "ignore" });
  originPort = await listen(https({ cert: readFileSync(join(fixture, "cert.pem")), key: readFileSync(join(fixture, "key.pem")) }, (_req, res) => { originHits++; res.end("proxy-only documentation"); }), "127.0.0.1");
  directPort = await listen(tcp((socket) => { directHits++; socket.destroy(); }), "localhost");
  const proxy = http();
  proxy.on("connect", (request, client, head) => {
    tunnels.push(request.url!);
    const upstream = connect(originPort, "127.0.0.1"); sockets.add(upstream);
    upstream.on("close", () => sockets.delete(upstream));
    upstream.on("error", () => client.destroy()); client.on("error", () => upstream.destroy());
    upstream.once("connect", () => { client.write("HTTP/1.1 200 Connection Established\r\n\r\n"); if (head.length) upstream.write(head); upstream.pipe(client); client.pipe(upstream); });
  });
  proxyPort = await listen(proxy, "127.0.0.1");
}, 15_000);
afterAll(async () => { for (const socket of sockets) socket.destroy(); await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve())))); rmSync(fixture, { recursive: true, force: true }); });

async function run(mode: "environment" | "global" | "native" | "custom-ca" | "initialized", options: { noProxy?: boolean; untrusted?: boolean; refused?: boolean; flags?: string[]; proxyOptIn?: boolean; checkedAddress?: string; dualAddress?: boolean } = {}) {
  const code = `
    ${mode === "initialized" ? "await fetch('data:text/plain,initialize-native-fetch');" : ""}
    const { EnvHttpProxyAgent, Agent, setGlobalDispatcher } = await import( ${JSON.stringify(pathToFileURL(join(root, "node_modules/undici/index.js")).href)});
    ${mode === "global" || (mode === "environment" && !process.allowedNodeEnvironmentFlags.has("--use-env-proxy")) ? "setGlobalDispatcher(new EnvHttpProxyAgent());" : ""}
    ${mode === "custom-ca" ? `setGlobalDispatcher(new Agent({connect:{ca:${JSON.stringify(readFileSync(join(fixture,"cert.pem"),"utf8"))}}}));` : ""}
    const { fetchUrl } = await import(${JSON.stringify(pathToFileURL(join(root,"dist/fetcher.js")).href)});
    const url=${JSON.stringify(`https://localhost:${options.noProxy ? originPort : directPort}/docs`)};
    const result=${mode === "native" ? "await fetch(url).then(async r=>({status:r.status,body:await r.text()}))" : `await fetchUrl(url,{maxBytes:512,strictDns:true,allowInternalHosts:${!options.refused},operationSignal:AbortSignal.timeout(4000)${options.dualAddress ? `,lookup:async()=>[{address:"::1",family:6},{address:"127.0.0.1",family:4}]` : options.checkedAddress ? `,lookup:async()=>[{address:${JSON.stringify(options.checkedAddress)},family:4}]` : ""}})`};
    console.log(JSON.stringify(result));
    process.exit(0);
  `;
  const env = { ...process.env, HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`, https_proxy: `http://127.0.0.1:${proxyPort}`, HTTP_PROXY: "", http_proxy: "", NO_PROXY: options.noProxy ? "localhost" : "", no_proxy: options.noProxy ? "localhost" : "", NODE_EXTRA_CA_CERTS: options.untrusted ? "" : join(fixture, "cert.pem"), NODE_USE_ENV_PROXY: mode === "environment" || mode === "native" || options.proxyOptIn ? "1" : "0", NODE_OPTIONS: "", VIBECTX_DEBUG: mode === "custom-ca" || options.dualAddress ? "1" : "0" };
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const child = spawn(process.execPath, [...(options.flags ?? []), "--input-type=module", "-e", code], { env });
    let stdout = "", stderr = ""; const timer = setTimeout(() => { child.kill(); reject(new Error("proxy client timeout")); }, 10_000);
    child.stdout.on("data", (chunk) => stdout += chunk); child.stderr.on("data", (chunk) => stderr += chunk);
    child.on("error", reject); child.on("close", (status) => { clearTimeout(timer); if (status) reject(new Error(stderr)); else { try { resolve({ ...JSON.parse(stdout), diagnostic: stderr }); } catch { reject(new Error(stdout + stderr)); } } });
  });
}
it("honors explicit proxy opt-in flags and overrides", () => {
  expect(environmentProxyEnabled({ NODE_USE_ENV_PROXY: "1" }, [])).toBe(true);
  expect(environmentProxyEnabled({ NODE_OPTIONS: "--use-env-proxy" }, [])).toBe(true);
  expect(environmentProxyEnabled({ NODE_USE_ENV_PROXY: "1" }, ["--no-use-env-proxy"])).toBe(false);
  expect(environmentProxyEnabled({}, [])).toBe(false);
});
it("native fetch through the production path reaches a proxy-only origin using a checked CONNECT address", async (context) => {
  if (!process.allowedNodeEnvironmentFlags.has("--use-env-proxy")) context.skip();
  tunnels = []; const before = directHits;
  expect((await run("environment")).status).toBe("ok");
  expect(tunnels).toHaveLength(1); expect(tunnels[0]).toMatch(new RegExp(`^(?:127\\.0\\.0\\.1|\\[::1\\]):${directPort}$`));
  expect(directHits).toBe(before);
});
it("preserves the native --use-env-proxy production configuration", async (context) => {
  if (!process.allowedNodeEnvironmentFlags.has("--use-env-proxy")) context.skip();
  const flags = ["--use-env-proxy"];
  expect((await run("native", { flags })).status).toBe(200);
  expect((await run("environment", { flags })).status).toBe("ok");
});
it("preserves an explicitly installed global proxy dispatcher", async () => {
  const before = directHits; expect((await run("global")).status).toBe("ok"); expect(directHits).toBe(before);
});
it("honors NO_PROXY while retaining the checked direct connection", async () => {
  tunnels = []; const before = originHits;
  expect((await run("environment", { noProxy: true })).status).toBe("ok"); expect(tunnels).toEqual([]); expect(originHits).toBe(before + 1);
});
it("continues to verify the origin certificate through the proxy", async () => {
  const before = originHits;
  expect((await run("environment", { untrusted: true })).status).toBe("miss"); expect(originHits).toBe(before);
});
it("refuses disallowed resolved addresses before opening a proxy tunnel", async () => {
  tunnels = []; expect((await run("environment", { refused: true })).status).toBe("refused"); expect(tunnels).toEqual([]);
});

it("keeps custom Agent CA configuration installed before module initialization", async () => {
  const result = await run("custom-ca", { noProxy: true, untrusted: true, checkedAddress: "127.0.0.1" });
  expect(result.status, JSON.stringify(result)).toBe("ok");
});
it("keeps an explicit global proxy when environment opt-in is also enabled", async () => {
  expect((await run("global", { proxyOptIn: true })).status).toBe("ok");
});
it("pins checked addresses even if native fetch initialized before module import", async () => {
  const before = originHits;
  expect((await run("initialized", { noProxy: true, checkedAddress: "127.0.0.2" })).status).toBe("miss");
  expect(originHits).toBe(before);
});

it("tries another checked address after a refused connection without repeating DNS", async () => {
  const result = await run("initialized", { noProxy: true, dualAddress: true });
  expect(result.status, JSON.stringify(result)).toBe("ok");
});
