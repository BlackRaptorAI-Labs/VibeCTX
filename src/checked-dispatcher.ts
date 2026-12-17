import { Agent, EnvHttpProxyAgent, Pool, ProxyAgent, Dispatcher, getGlobalDispatcher } from "undici";
import type { LookupFunction } from "node:net";
import { globalAgent as httpsGlobalAgent } from "node:https";
import type { ResolvedAddress } from "./address-policy.js";

const startupDispatcher = getGlobalDispatcher();
const proxyEnvironment = (env: NodeJS.ProcessEnv) => ({
  httpProxy: env.http_proxy || env.HTTP_PROXY || "",
  httpsProxy: env.https_proxy || env.HTTPS_PROXY || "",
  noProxy: env.no_proxy || env.NO_PROXY || "",
});
const nativeProxyEnvironment = () => (httpsGlobalAgent.options as { proxyEnv?: NodeJS.ProcessEnv }).proxyEnv;
const startupProxyEnvironment = proxyEnvironment(nativeProxyEnvironment() ?? process.env);
const retryableConnection = (error: Error & { code?: string }) =>
  ["ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH", "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT"].includes(error.code ?? "");

/** Retry only failed tunnel establishment, before origin TLS or response bytes. */
class CheckedProxyPool extends Pool {
  constructor(origin: string | URL, options: Pool.Options, private readonly target: URL,
    private readonly addresses: ResolvedAddress[], private readonly signal?: AbortSignal) { super(origin, options); }
  override connect(options: Omit<Dispatcher.ConnectOptions, "origin">): Promise<Dispatcher.ConnectData>;
  override connect(options: Omit<Dispatcher.ConnectOptions, "origin">, callback: (error: Error | null, data: Dispatcher.ConnectData) => void): void;
  override connect(options: Omit<Dispatcher.ConnectOptions, "origin">, callback?: (error: Error | null, data: Dispatcher.ConnectData) => void): Promise<Dispatcher.ConnectData> | void {
    if (!callback) return new Promise((resolve, reject) => this.connect(options, (error, data) => error ? reject(error) : resolve(data)));
    const attempt = (index: number): void => {
      if (this.signal?.aborted) { callback(this.signal.reason, undefined!); return; }
      const address = this.addresses[index]!;
      const authority = `${address.family === 6 ? `[${address.address}]` : address.address}:${this.target.port || "443"}`;
      // ProxyAgent supplies object headers, including proxy authentication. Keep
      // them, but CONNECT authority and Host must name the same checked peer.
      const headers = { ...options.headers, host: authority };
      super.connect({ ...options, path: authority, headers }, (error, data) => {
        const retry = error ? retryableConnection(error) : [403, 502, 503, 504].includes(data.statusCode);
        if (this.signal?.aborted) {
          data?.socket?.on("error", () => {}).destroy();
          callback(this.signal.reason, undefined!);
        } else if (retry && index + 1 < this.addresses.length) {
          data?.socket?.on("error", () => {}).destroy();
          attempt(index + 1);
        } else callback(error, data);
      });
    };
    attempt(0);
  }
}

/** A checked destination with the existing Agent's TLS/connector configuration intact. */
class CheckedGlobalDispatcher extends Dispatcher {
  constructor(private readonly delegate: Dispatcher, private readonly target: URL, private readonly addresses: ResolvedAddress[], private readonly signal?: AbortSignal) { super(); }
  dispatch(request: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler): boolean {
    const headers = request.headers;
    const pairs: string[] = [];
    if (Array.isArray(headers)) {
      for (let i = 0; i < headers.length; i += 2) if (headers[i]!.toLowerCase() !== "host") pairs.push(headers[i]!, headers[i + 1]!);
    } else if (headers) {
      for (const [key, value] of Object.entries(headers)) if (key.toLowerCase() !== "host" && value !== undefined) {
        for (const item of Array.isArray(value) ? value : [value]) pairs.push(key, String(item));
      }
    }
    pairs.push("host", this.target.host);
    const attempt = (index: number): boolean => {
      const address = this.addresses[index]!;
      const destination = new URL(this.target);
      destination.hostname = address.family === 6 ? `[${address.address}]` : address.address;
      let responseStarted = false;
      const forwarded = new Proxy(handler, { get: (original, key) => {
        if (key === "onHeaders" || key === "onResponseStart") return (...args: unknown[]) => {
          responseStarted = true;
          const callback = Reflect.get(original, key) as ((...values: unknown[]) => unknown) | undefined;
          return callback?.apply(original, args);
        };
        if (key === "onError" || key === "onResponseError") return (...args: unknown[]) => {
          const error = args.at(-1) as Error & { code?: string };
          const forwardError = (failure: unknown): void => {
            const callback = Reflect.get(original, key) as ((...values: unknown[]) => void) | undefined;
            callback?.apply(original, [...args.slice(0, -1), failure]);
          };
          if (!responseStarted && !this.signal?.aborted && index + 1 < this.addresses.length && retryableConnection(error)) {
            try { attempt(index + 1); } catch (failure) { forwardError(failure); }
          } else forwardError(error);
        };
        const value = Reflect.get(original, key);
        return typeof value === "function" ? value.bind(original) : value;
      } });
      return this.delegate.dispatch({ ...request, origin: destination.origin, headers: pairs }, forwarded);
    };
    return attempt(0);
  }
  // The global delegate belongs to the embedding application, not this request.
  destroy(): Promise<void> { return Promise.resolve(); }
  close(): Promise<void> { return Promise.resolve(); }
}

/** Node's explicit environment-proxy opt-in, including command-line overrides. */
export function environmentProxyEnabled(env: NodeJS.ProcessEnv = process.env, args = process.execArgv): boolean {
  let enabled = env.NODE_USE_ENV_PROXY === "1";
  const options = [...(env.NODE_OPTIONS ?? "").matchAll(/(?:^|[\s"'])(--(?:no-)?use-env-proxy)(?=$|[\s"'])/g)].map((match) => match[1]!);
  for (const flag of [...options, ...args]) {
    if (flag === "--use-env-proxy") enabled = true;
    if (flag === "--no-use-env-proxy") enabled = false;
  }
  return enabled;
}

/** Returned dispatchers are owned by this request and must be destroyed after body consumption.
 * Caller-installed global dispatchers remain caller-owned and are used by native fetch as-is.
 */
export function checkedDispatcher(url: string, addresses: ResolvedAddress[], signal?: AbortSignal): Dispatcher | undefined {
  const target = new URL(url);
  const hostname = target.hostname;
  const lookup: LookupFunction = (name, options, callback) => {
    const eligible = addresses.filter((address) => !options.family || address.family === options.family);
    if (name !== hostname || !eligible.length) callback(Object.assign(new Error("No checked address for connection"), { code: "ENOTFOUND" }), "", 0);
    else if (options.all) (callback as (err: null, values: typeof eligible) => void)(null, eligible);
    else callback(null, eligible[0]!.address, eligible[0]!.family);
  };
  const global = getGlobalDispatcher();
  const nativeWrapper = global.constructor.name === "Dispatcher1Wrapper";
  // Preserve explicit proxy objects even when Node's environment opt-in is enabled.
  if (global instanceof EnvHttpProxyAgent || global instanceof ProxyAgent) return undefined;
  // Node can install an opaque proxy wrapper at runtime. It must see the
  // original hostname for NO_PROXY and caller routing, rather than a checked IP.
  if (nativeWrapper && global !== startupDispatcher) return undefined;
  const nativeEnv = nativeProxyEnvironment();
  const nativePolicyChanged = nativeEnv !== undefined &&
    JSON.stringify(proxyEnvironment(nativeEnv)) !== JSON.stringify(startupProxyEnvironment);
  if (nativeWrapper && nativePolicyChanged) return undefined;
  const modern = (globalThis as unknown as Record<symbol, { constructor?: { name: string } } | undefined>)[Symbol.for("undici.globalDispatcher.2")];
  const nativeProxy = modern?.constructor?.name === "EnvHttpProxyAgent";
  if (environmentProxyEnabled() && (nativeWrapper || global.constructor.name === "EnvHttpProxyAgent") && global === startupDispatcher) {
    for (const value of [startupProxyEnvironment.httpProxy, startupProxyEnvironment.httpsProxy]) {
      if (value && !["http:", "https:"].includes(new URL(value).protocol)) {
        throw new Error("Checked environment proxies require HTTP(S); use a caller-owned dispatcher for SOCKS routing");
      }
    }
    return new EnvHttpProxyAgent({
      ...startupProxyEnvironment,
      connect: { lookup, servername: hostname, rejectUnauthorized: true },
      requestTls: { servername: hostname, rejectUnauthorized: true },
      clientFactory: (origin, options) => new CheckedProxyPool(origin, options, target, addresses, signal),
    });
  }
  if (nativeWrapper && nativeProxy) return undefined;
  // An explicitly installed global dispatcher may carry proxy credentials, custom
  // CA settings, or routing policy. Never silently replace or destroy it. Its
  // connection/resolution policy is trusted application configuration; the caller
  // still applies hostname, resolved-address, redirect and consent checks per hop.
  if (global instanceof Agent || global.constructor.name === "Agent" || nativeWrapper) return new CheckedGlobalDispatcher(global, target, addresses, signal);
  return undefined;
}
