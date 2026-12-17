import type { LibraryEntry } from "./registry.js";
import { readCache, writeCache, touchCache, type CacheHit } from "./cache.js";
import { isAllowedLink, isForbiddenHost, type LinkPolicy, MAX_REMOTE_URL_LENGTH } from "./link-policy.js";
import { USER_AGENT } from "./version.js";
import { classifyFetchError, debugEvent } from "./debug.js";
import { checkResolvedAddress, type AddressLookup } from "./address-policy.js";
import { Semaphore } from "./concurrency.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { domainToASCII } from "node:url";
import type { Dispatcher } from "undici";
import { checkedDispatcher } from "./checked-dispatcher.js";

export { isAllowedLink, type LinkPolicy } from "./link-policy.js";

/** What the MCP server's consent currently permits, read again before every request. */
export interface NetworkPermission {
  /** False once consent is declined: no further request of any kind. */
  network: () => boolean;
  /** True only while consent is `allowed`: npm and PyPI requests carry package names. */
  registry: () => boolean;
}

/** Hosts run by npm or PyPI (or, for registry.yarnpkg.com, passing requests on to npm) that take
 *  a package name in the request: metadata, package pages, download counts, files, per-package
 *  docs and inspection pages, and the old names that redirect to them with the name kept. The MCP
 *  server requests none of them without `allowed` consent. A typed CLI command with no saved
 *  answer may reach them; after a saved decline it may not. Documentation sites such as
 *  docs.npmjs.com and docs.python.org take no package name and are not listed. */
const REGISTRY_HOSTS = new Set([
  "registry.npmjs.org", "registry.npmjs.com", "registry.yarnpkg.com", "replicate.npmjs.com", "skimdb.npmjs.com",
  "api.npmjs.org", "npmjs.com", "www.npmjs.com", "npmjs.org", "www.npmjs.org",
  "pypi.org", "www.pypi.org", "pypi.python.org", "cheeseshop.python.org", "pypi.io", "www.pypi.io", "upload.pypi.org",
  "test.pypi.org", "testpypi.python.org", "test.pypi.io",
  "files.pythonhosted.org", "test-files.pythonhosted.org", "pythonhosted.org", "packages.python.org",
  "conveyor.us-east-2.pypi.io", "conveyor.ingress.us-east-2.pypi.io",
  "pypa-pypi-conveyor-57b33cba-web.hosted.pypi.io", "pypa-default-pypi-conveyor-50e6d72e-web.hosted.pypi.io",
  "inspector.pypi.io", "inspector.us-east-2.pypi.io", "inspector.ingress.us-east-2.pypi.io",
  "pypi-inspector-inspector-442c9b3d-web.hosted.pypi.io",
]);
const networkPermission = new AsyncLocalStorage<NetworkPermission>();

/** Run `work` (and everything it starts, background work included) under the MCP server's
 *  consent. Each request re-checks it immediately before it is sent, so a decline arriving
 *  mid-run stops the next request, not only the next tool call. The CLI sets its own: a typed
 *  command may fetch public docs, but a saved decline still keeps names off npm and PyPI. */
export function runWithNetworkPermission<T>(permission: NetworkPermission, work: () => T): T {
  return networkPermission.run(permission, work);
}

/** The one spelling a hostname is compared in for consent: lowercase, IDNA (punycode) form, and
 *  one trailing dot removed, so `REGISTRY.npmjs.org.` is the registry it resolves to. */
export function consentHostname(hostname: string): string {
  const lower = hostname.trim().toLowerCase();
  const ascii = domainToASCII(lower) || lower;
  return ascii.endsWith(".") ? ascii.slice(0, -1) : ascii;
}

/** True for a host that receives package names for npm or PyPI, in any spelling of its name. */
export function isRegistryHost(hostname: string): boolean {
  const host = consentHostname(hostname);
  return REGISTRY_HOSTS.has(host) || host.endsWith(".hosted.pypi.io") || host.endsWith(".us-east-2.pypi.io");
}

/** The reason a request may not be sent under the current consent, or undefined. */
function consentStop(hostname: string | undefined): string | undefined {
  const permission = networkPermission.getStore();
  if (permission === undefined) return undefined;
  if (!permission.network()) return "consent-declined";
  if (hostname !== undefined && isRegistryHost(hostname) && !permission.registry()) return "consent-registry";
  return undefined;
}

export interface DocResult {
  content: string;
  /** The CANDIDATE URL this document was requested under — one of `entry.urls`, or the link
   *  extracted from an index page. Stays the cache/search-index key throughout:
   *  `writeCache`/`readCache` are keyed by this value, and `search-index.ts`'s hash+url gate
   *  correlates against it, so it must never be silently replaced by `finalUrl` below — doing
   *  so would make every redirected document's index entry permanently "not this URL" and
   *  force a full re-tokenization on every search, forever. */
  url: string;
  /** The URL this content was ACTUALLY served from: `url` above unless a
   *  redirect moved the fetch elsewhere, in which case this is where it landed. `get-docs.ts`
   *  uses THIS, not `url`, to resolve the document's own relative links and to decide which
   *  hosts its followed links may reach — resolving a cross-host-redirected primary document's
   *  relative links against the ORIGINAL host would be wrong (they were never
   *  served from there) and could refuse a link that is actually same-origin with the document
   *  as fetched, or (less likely, but not excluded) allow one that is not. Equal to `url` when
   *  there was no redirect, including every cache-hit path that never asked the network at all
   *  and has no live `fetchUrl` result to consult — see `cache-meta.ts`'s `CacheMeta.finalUrl`
   *  for how this survives past the fetch that first observed it. */
  finalUrl: string;
  /** When this document's cache meta was last written, ISO — the exact value
   *  persisted by `writeCache`/`touchCache`, not a freshly-taken `new Date()` that could
   *  disagree with it. */
  fetchedAt: string;
  /** Past this document's TTL. Structurally identical to `staleNote !== undefined`
   *  today (every path below that omits `staleNote` also served a definitely-fresh copy), kept as
   *  its own field rather than re-derived so a caller reads staleness without parsing prose.
   *  Distinct from `notModified` below, not a THIRD copy of the same fact: `stale`/`staleNote`
   *  answer "is this copy past TTL" (true only on the network-unreachable fallback path);
   *  `notModified` answers "was THIS fetch a 304 revalidation of already-fresh content" (true
   *  only on that path) — the two conditions are mutually exclusive by construction, never set
   *  together. */
  stale: boolean;
  /** True when this content is the SAME bytes already cached, confirmed by a
   *  304 Not Modified revalidation rather than downloaded fresh. `refresh.ts` uses this
   *  (alongside `staleNote`, see `isDocUnchanged` below) to decide whether a refresh actually
   *  changed anything: a caller that drops a library's followed-page cache on every "successful"
   *  refresh, without this distinction, drops it even when nothing changed (see
   *  `dropFollowedPageCache`'s own doc comment in cache.ts). ETag-only: `fetchUrl` sends
   *  `if-none-match` and nothing else — no `if-modified-since` / `last-modified` support exists
   *  anywhere in this codebase — so a docs site that serves no `etag` can never produce a 304
   *  here and still drops its followed pages on every refresh. */
  notModified?: true;
  /** Present when the network failed and cached content past its TTL was served. */
  staleNote?: string;
  /** Candidates refused for size during this call before this document was served.
   *  Not persisted: a later cache-only call has not observed a new size refusal. */
  skippedTooLarge?: string[];
}

/** The one predicate for "this `DocResult` is not
 *  NEW content", used identically by both `refresh.ts` (guarding the direct-fetch drop) and
 *  `resolve.ts` (deriving `ResolveOutcome.unchanged` for the resolved-entry drop), so the two
 *  guards are structurally the same rule rather than two hand-written spellings that happen to
 *  agree. True for a 304 revalidation (`notModified`) or a stale-cache fallback because the
 *  network was unreachable (`staleNote`) — in both cases the primary document on disk was not
 *  rewritten (see `dropFollowedPageCache`'s doc comment in cache.ts for why that is the
 *  correct predicate, not "did the origin server confirm nothing changed"). */
export function isDocUnchanged(doc: Pick<DocResult, "notModified" | "staleNote">): boolean {
  return doc.notModified === true || doc.staleNote !== undefined;
}

const DEFAULT_TTL_HOURS = 168; // 7 days

/** Largest primary document (llms-full.txt etc.) we will download. Prisma's
 *  llms-full.txt is ~5 MB, so this leaves headroom. */
export const PRIMARY_DOC_MAX_BYTES = 25 * 1024 * 1024;
/** Largest single followed index page we will download. */
export const LINKED_PAGE_MAX_BYTES = 2 * 1024 * 1024;

export interface FetchOutcome {
  /** `refused`: a redirect target or the final URL failed the guard (left the allowed
   *  hosts, or was not https on a public host) — never requested, body never read.
   *  `too-large`: exceeded `maxBytes`. `miss`: HTTP failure, > MAX_REDIRECT_HOPS, or no Location. */
  status: "ok" | "not-modified" | "miss" | "refused" | "too-large";
  body?: string;
  etag?: string;
  /** The response's HTTP status code, set only on the `"http-status"` miss
   *  reason (a real response was received and `!res.ok`). Every OTHER `miss` reason (a
   *  redirect loop, an unparsable Location, html-served-as-200, a thrown network error) has
   *  no real status to report and leaves this undefined — a caller that needs "was this
   *  genuinely a 404" (the registry-metadata existence check `resolve.ts` needs to
   *  distinguish "package does not exist" from "network unreachable") must check this field,
   *  not merely `status === "miss"`, which conflates both. */
  httpStatus?: number;
  /** Safe failure class for update guidance. Never contains a raw URL or exception text. */
  failureKind?: "network" | "aborted" | "html-response";
  /** The URL this request actually landed on after following redirects
   *  (`final` below), present whenever a response was actually obtained (`ok` and
   *  `not-modified` — a 304 still follows redirects to reach whichever server answered it).
   *  Equal to the requested `url` when nothing redirected. Absent on `refused`/`too-large`/
   *  `miss`: no content was ever accepted from those, so there is nothing for a caller to
   *  attribute to a "final" URL. */
  finalUrl?: string;
}

export interface FetchOptions {
  etag?: string;
  /** The URL whose host issued `etag` (the cached copy's final URL;
   *  defaults to the first URL). The validator is sent only to that host, on whichever hop
   *  reaches it, and never to any other. */
  etagUrl?: string;
  /** Hard cap on the downloaded body; enforced via Content-Length and while streaming. */
  maxBytes: number;
  /** When set, the response's final URL must pass `isAllowedLink` against this source
   *  document and policy — the same function the pre-fetch guard applied to the link. */
  linkGuard?: { sourceUrl: string; policy?: LinkPolicy };
  /** When set, the FIRST URL is content-derived too (resolved entries, registry metadata):
   *  the final URL must be https on a non-forbidden host even when no redirect happened.
   *  Redirect targets are held to that baseline for every caller (see hopAllowed). */
  publicFinalUrl?: boolean;
  /** Sent as the `Accept` header, when set; absent (the default) sends no `Accept` header at
   *  all. SCOPE: `fetchLinkedPage` sets this for followed index links; `getLibraryDoc` (the
   *  primary-document path) deliberately never does — content negotiation on the primary path
   *  could change what gets cached for a library that already works today, a far larger blast
   *  radius than the followed-link gap this exists to close. */
  accept?: string;
  /** (Tom's decision) — when true, a resolved address that is private,
   *  loopback, link-local or unique-local is ACCEPTED rather than refused, for this whole call:
   *  the primary fetch, every redirect hop it follows, and (via `fetchLinkedPage`'s own use of
   *  this option) a followed link whose source document belongs to the same opted-in entry.
   *  Absent/false (the default): any private resolved address is refused regardless of what
   *  the hostname TEXT says (`isForbiddenHost` already refuses the textually-obvious cases;
   *  this is the second, DNS-aware layer — see `address-policy.ts`'s own module comment). */
  allowInternalHosts?: boolean;
  /** Opt in to refusing DNS failures; unset/false retains the unpinned runtime fallback. */
  strictDns?: boolean;
  /** Test seam: overrides the DNS lookup `checkResolvedAddress` uses. Production
   *  code never sets this — see `address-policy.ts`. */
  lookup?: AddressLookup;
  /** Combined with the per-hop 20 s timeout via `AbortSignal.any`: whichever fires
   *  first aborts the in-flight request. Shared across every hop and candidate of ONE logical
   *  operation (one `getLibraryDoc` call, in practice — see that function) so a redirect chain
   *  or a many-candidate entry cannot outlast a stated ceiling by restarting the clock on each
   *  hop the way the per-hop timeout alone does (measured 120 s worst case per `fetchUrl`
   *  call, which would otherwise be unbounded across an entry's candidate list). Also doubles
   *  as caller cancellation: `server.ts` threads the MCP request's own `AbortSignal` in here for
   *  `get_docs`/`refresh`, so a client that gives up actually stops the in-flight fetch rather
   *  than it running to completion unobserved. */
  operationSignal?: AbortSignal;
}

/** https, no userinfo, on a host `isForbiddenHost` does not name; false for anything
 *  unparseable. The userinfo check matches every other URL-trust gate in this codebase
 *  (`link-policy.ts`'s `sanitizeRemoteUrl`, `validateLibraryUrl`, `isAllowedLink`): without it,
 *  a hop or final URL carrying `user:pass@` (the redirecting server's own, not the caller's)
 *  would be accepted, then persisted (`cache.ts`'s `finalUrl`) and rendered into the response.
 *  Not a credential-theft primitive either way — this process has no credential of its own to
 *  leak — but there's no reason this one check should be the odd one out. */
export function isPublicHttpsUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && u.username === "" && u.password === "" && !isForbiddenHost(u.hostname);
  } catch {
    return false;
  }
}

/** Redirect hops followed per request; beyond this the fetch is a miss. */
export const MAX_REDIRECT_HOPS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** The whole-operation deadline: shared across every candidate URL AND every
 *  redirect hop of ONE `getLibraryDoc` call, so the clock does not restart per hop or per
 *  candidate the way the per-hop `AbortSignal.timeout(20_000)` below does on its own (measured
 *  worst case 120 s for one `fetchUrl` call — a redirect chain each hop just under the
 *  per-hop timeout — times an otherwise UNCAPPED candidate count). ASSUMED:
 *  not a measurement of real-world docs-site latency, a judgement that one operation's total
 *  network time should be boundable to "about a minute, worst case" regardless of how many
 *  candidates or hops it takes to get there — generous next to a single legitimate fetch
 *  (typically well under a second), firm against a pathological candidate list or redirect
 *  chain. The per-hop timeout stays: it is still what bounds ONE stalled request against a
 *  server that accepts the connection and then never answers. */
export const OPERATION_DEADLINE_MS = 60_000;

/** The one process-wide fan-out ceiling every network fetch this process makes goes
 *  through (`fetchUrl`, below): `get_docs`, `refresh`, `resolve_library`, `warm_project`,
 *  `doctor` and the startup autowarm all fetch through this same function, so this is a
 *  genuinely SHARED limit, not a second, uncoordinated one layered next to `AUTOWARM_CONCURRENCY`
 *  (2, `autowarm.ts`), `WARM_CONCURRENCY` (4, `warm.ts`) or `DOCTOR_CONCURRENCY` (3, `doctor.ts`)
 *  — those bound how many ENTRIES one of those operations processes in parallel; this bounds how
 *  many requests are in flight across the WHOLE process at once, which none of them, nor any
 *  interactive `get_docs`/`refresh` call, bounds on its own (N concurrent tool calls could
 *  each spawn their own unbounded fan-out with no common ceiling). ASSUMED: set above every
 *  individual operation's own local cap (so a single operation is never serialised BELOW its
 *  own already-tested concurrency by this outer limit) while
 *  still bounding the aggregate a local, single-user machine reasonably fields at once. */
export const FETCH_CONCURRENCY_LIMIT = 6;

const fetchLimiter = new Semaphore(FETCH_CONCURRENCY_LIMIT);

/**
 * May a redirect target (or the final URL) be requested under `opts`? Every redirect
 * target — whoever configured the first URL — must be https on a public host: an
 * operator's curated primary may redirect across hosts but never to http, an IP
 * literal or localhost. On top of that, the caller's guard applies: `linkGuard` runs
 * `isAllowedLink` (the same function as the pre-fetch check); `publicFinalUrl` is the
 * baseline itself.
 */
function hostOf(u: string): string | undefined {
  try {
    return new URL(u).host;
  } catch {
    return undefined;
  }
}

function hopAllowed(target: string, opts: FetchOptions): boolean {
  if (target.length > MAX_REMOTE_URL_LENGTH) return false;
  if (!isPublicHttpsUrl(target)) return false;
  if (opts.linkGuard !== undefined && !isAllowedLink(target, opts.linkGuard.sourceUrl, opts.linkGuard.policy)) return false;
  return true;
}

/** `res.url` is WHATWG-serialised (`https://127.0.0.1:8443/`) and
 *  carries no fragment; a configured url may be neither (`https://127.0.0.1:8443`, `…/a#b`).
 *  Compare serialised forms without the fragment, so the operator's own first URL is never
 *  mistaken for a redirect to another host. */
function sameUrl(final: string, configured: string): boolean {
  if (final === configured) return true;
  try {
    const href = new URL(configured);
    href.hash = "";
    return final === href.href;
  } catch {
    return false;
  }
}

/** Read a body up to `maxBytes`; `undefined` once the cap is exceeded (the stream
 *  is cancelled so no further bytes are pulled). */
async function readBodyCapped(res: Response, maxBytes: number): Promise<string | undefined> {
  if (!res.body) {
    const text = await res.text();
    return text.length > maxBytes ? undefined : text;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    joined.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder().decode(joined);
}

/** One capped, timed-out GET. Exported for the resolver's registry-metadata lookups
 *  (which need the same byte cap and HTML-as-200 detection); everything else goes
 *  through getLibraryDoc / fetchLinkedPage. */
export async function fetchUrl(url: string, opts: FetchOptions): Promise<FetchOutcome> {
  // VIBECTX_DEBUG diagnostics are ADDITIVE — every `debugEvent` below is a
  // stderr line and nothing else. No policy, redirect decision, byte cap or returned value
  // in this function is read from, or changed by, any of them. Nor can one THROW past a
  // return: `debugEvent` never raises, which is what makes the call in the catch
  // block below safe — a diagnostic must not turn a handled failure into an unhandled one.
  //
  // Three event names, one per outcome, and `reason` names the specific cause within it
  // (the README promises a line for every fetch failure, including `refused` and `too-large`,
  // the two outcomes a user is most likely to need explained):
  //   fetch.miss       http-status · html-not-text · empty-body · redirect-no-location ·
  //                    redirect-hops · redirect-unparsable · not-modified-uncached (
  //                    a 304 answered with no If-None-Match sent) · and the thrown-error reasons
  //                    `classifyFetchError` returns (timeout, dns, connection-refused, …)
  //   fetch.refused    not-public · redirect-host · final-host · link-policy ·
  //                    resolved-address (a textually-fine hostname resolved to a
  //                    private, loopback, link-local or unique-local address)
  //   fetch.too-large  content-length (declared, refused before the body is read) · body-cap
  //                    (the cap hit mid-stream, so the true size is unknown)
  // A `refused` line names the target it refused in `to=` when a redirect moved it — that is
  // the whole diagnostic value, and it is the URL the guard already decided against, never a
  // URL that was fetched. Every return path in this function emits exactly one line.
  const startedAt = Date.now();
  // Checked BEFORE even queueing for a concurrency slot: once the whole-operation
  // deadline (or the caller's own cancellation) has already fired, a fresh candidate URL in the
  // same `getLibraryDoc` loop must fail immediately, not spend a DNS lookup and a fetch attempt
  // finding that out — this is what turns "many-candidate entry, all slow" into a bounded total
  // regardless of how many candidates remain, rather than one abort per candidate in sequence.
  if (opts.operationSignal?.aborted) {
    debugEvent("fetch.miss", { url, reason: "operation-deadline", ms: Date.now() - startedAt });
    return { status: "miss" };
  }
  // The one process-wide fetch-concurrency ceiling. Acquired for the FULL lifetime
  // of this call (every hop, not just the first request) and released via `finally` below so a
  // thrown error, an early `return`, or the address/host guards refusing before any request is
  // ever made all still free the slot.
  let releaseFetchSlot: () => void;
  try { releaseFetchSlot = await fetchLimiter.acquire(opts.operationSignal); }
  catch (error) {
    if (!opts.operationSignal?.aborted) throw error;
    debugEvent("fetch.miss", { url, reason: "operation-deadline", ms: Date.now() - startedAt });
    return { status: "miss" };
  }
  const dispatchers: Dispatcher[] = [];
  try {
    const headers: Record<string, string> = {
      "user-agent": USER_AGENT, // src/version.ts — the manifest's version, not a second copy of it
    };
    if (opts.accept) headers["accept"] = opts.accept;
    let etagHost: string | undefined;
    try {
      etagHost = opts.etag ? new URL(opts.etagUrl ?? url).host : undefined;
    } catch {
      etagHost = undefined;
    }
    // Redirects are followed by hand: with redirect:"follow"
    // the runtime would issue the request to the Location before any check could run —
    // a blind SSRF for a 302 to http://127.0.0.1/. Each Location is checked BEFORE it is
    // requested; on refusal no request is made.
    if (opts.publicFinalUrl && !isPublicHttpsUrl(url)) {
      // content-derived first URL: checked before requesting, so no request is made
      debugEvent("fetch.refused", { url, reason: "not-public", ms: Date.now() - startedAt });
      return { status: "refused" };
    }
    let current = url;
    let res: Response;
    for (let hop = 0; ; hop++) {
      // The deadline may have fired while a PREVIOUS hop's own 20 s request was
      // in flight (its `AbortSignal.any` already caught that case) or between hops (this
      // check). Same reasoning as the pre-loop check above, one level down.
      if (opts.operationSignal?.aborted) {
        debugEvent("fetch.miss", { url, reason: "operation-deadline", to: current, ms: Date.now() - startedAt });
        return { status: "miss" };
      }
      // Resolve and validate this hop before creating its pinned dispatcher. Reject malformed
      // hostnames before consent matching or DNS; redirects use the same path.
      const hopHostname = (() => {
        try {
          return new URL(current).hostname;
        } catch {
          return undefined;
        }
      })();
      if (hopHostname === undefined || hopHostname.endsWith("..") || hopHostname.replace(/\.$/, "").includes("..")) {
        return { status: "refused" };
      }
      const signal = opts.operationSignal ? AbortSignal.any([AbortSignal.timeout(20_000), opts.operationSignal]) : AbortSignal.timeout(20_000);
      let dispatcher: Dispatcher | undefined;
      const stoppedBefore = consentStop(hopHostname);
      if (stoppedBefore !== undefined) {
        debugEvent("fetch.miss", { url, reason: stoppedBefore, to: current, ms: Date.now() - startedAt });
        return { status: "miss" };
      }
      if (hopHostname !== undefined) {
        const addrCheck = await checkResolvedAddress(hopHostname, {
          allowInternalHosts: opts.allowInternalHosts,
          strictDns: opts.strictDns,
          lookup: opts.lookup,
        });
        if (!addrCheck.ok) {
          debugEvent("fetch.refused", { url, reason: "resolved-address", to: current, detail: addrCheck.reason, ms: Date.now() - startedAt });
          return { status: "refused" };
        }
        if (addrCheck.addresses !== undefined) {
          dispatcher = checkedDispatcher(current, addrCheck.addresses, signal);
          if (dispatcher) dispatchers.push(dispatcher);
        }
      }
      // The validator goes only to the host that issued it.
      if (opts.etag && etagHost !== undefined && hostOf(current) === etagHost) headers["if-none-match"] = opts.etag;
      else delete headers["if-none-match"];
      // Checked again after the address lookup: consent may have changed while it ran.
      const stopped = consentStop(hopHostname);
      if (stopped !== undefined) {
        debugEvent("fetch.miss", { url, reason: stopped, to: current, ms: Date.now() - startedAt });
        return { status: "miss" };
      }
      res = await fetch(current, {
        headers,
        redirect: "manual",
        signal,
        dispatcher,
      } as RequestInit & { dispatcher?: Dispatcher });
      if (!REDIRECT_STATUSES.has(res.status)) break;
      const location = res.headers.get("location");
      await res.body?.cancel();
      if (location === null || hop >= MAX_REDIRECT_HOPS) {
        debugEvent("fetch.miss", {
          url,
          reason: location === null ? "redirect-no-location" : "redirect-hops",
          status: res.status,
          ms: Date.now() - startedAt,
        });
        return { status: "miss" };
      }
      let next: string;
      try {
        next = new URL(location, current).href; // relative Locations resolve against the current URL
      } catch {
        debugEvent("fetch.miss", { url, reason: "redirect-unparsable", status: res.status, ms: Date.now() - startedAt });
        return { status: "miss" };
      }
      if (!hopAllowed(next, opts)) {
        debugEvent("fetch.refused", { url, reason: "redirect-host", to: next, status: res.status, ms: Date.now() - startedAt });
        return { status: "refused" };
      }
      current = next;
    }
    // Final-URL check kept: should a runtime report a different res.url, judge that too.
    // (No redirect happened when res.url equals the operator's own first URL.)
    const final = res.url || current;
    if (!sameUrl(final, url) && !hopAllowed(final, opts)) {
      await res.body?.cancel();
      debugEvent("fetch.refused", { url, reason: "final-host", to: final, status: res.status, ms: Date.now() - startedAt });
      return { status: "refused" };
    }
    if (opts.linkGuard !== undefined && !isAllowedLink(final, opts.linkGuard.sourceUrl, opts.linkGuard.policy)) {
      await res.body?.cancel();
      debugEvent("fetch.refused", { url, reason: "link-policy", to: final, status: res.status, ms: Date.now() - startedAt });
      return { status: "refused" };
    }
    if (opts.publicFinalUrl && !isPublicHttpsUrl(final)) {
      await res.body?.cancel();
      debugEvent("fetch.refused", { url, reason: "not-public", to: final, status: res.status, ms: Date.now() - startedAt });
      return { status: "refused" };
    }
    if (res.status === 304) {
      // Every early return in this function consumes the body (`res.body?.cancel()`) before
      // returning, this one included. A 304 response is defined to carry no body, but relying
      // on that rather than the same discipline every other branch follows would be an
      // asymmetry for no gain.
      await res.body?.cancel();
      // An UNSOLICITED 304 (this call sent no `If-None-Match` at all — `opts.etag` is
      // undefined — yet the server answered 304 anyway) is silently skipped by every caller
      // (`getLibraryDoc`/`fetchLinkedPage` only act on `not-modified` when they ALSO have a
      // cached copy to revalidate), unlike every other skip/refusal/miss reason this function
      // already logs. Diagnostic only — `status` is still `not-modified`, unchanged for callers.
      if (opts.etag === undefined) {
        debugEvent("fetch.miss", { url, reason: "not-modified-uncached", status: res.status, ms: Date.now() - startedAt });
      } else if (headers["if-none-match"] === undefined) {
        // The host that answered was not sent the validator (it did not issue
        // it), so this 304 does not vouch for the cached copy: a miss, not "unchanged".
        debugEvent("fetch.miss", { url, reason: "not-modified-after-host-change", to: final, status: res.status, ms: Date.now() - startedAt });
        return { status: "miss" };
      }
      return { status: "not-modified", finalUrl: final };
    }
    if (!res.ok) {
      await res.body?.cancel();
      debugEvent("fetch.miss", { url, reason: "http-status", status: res.status, ms: Date.now() - startedAt });
      return { status: "miss", httpStatus: res.status };
    }
    const declared = Number(res.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > opts.maxBytes) {
      await res.body?.cancel();
      debugEvent("fetch.too-large", {
        url,
        reason: "content-length",
        bytes: declared,
        limit: opts.maxBytes,
        ms: Date.now() - startedAt,
      });
      return { status: "too-large" };
    }
    const body = await readBodyCapped(res, opts.maxBytes);
    if (body === undefined) {
      // No declared length, or a lying one: the cap was hit while streaming, so the exact
      // size is unknown — `limit` is what is known and `bytes` is deliberately absent.
      debugEvent("fetch.too-large", { url, reason: "body-cap", limit: opts.maxBytes, ms: Date.now() - startedAt });
      return { status: "too-large" };
    }
    // HTML-served-as-text guard. An HTML response — typically a site's 404 or error page
    // served with a 200 status — must not be cached and served as if it were real document
    // content. Two shapes it must catch: a doctype preceded by enough content to land past a
    // short fixed window (a long HTML `<head>`), and actual HTML served at a `.md`-suffixed
    // URL — a `.md` extension does not imply markdown content, since a redirect (or a
    // misconfigured/hostile server) can trivially defeat that assumption.
    //
    // It does NOT scan the WHOLE body for the literal substring: several shipped defaults'
    // first candidate is a full `llms-full.txt` dump (Astro, SvelteKit, and plausibly others),
    // and real documentation for a web framework can legitimately quote `<!doctype html`
    // somewhere in tens of thousands of lines (a documented HTML layout example) — a substring
    // search over the WHOLE body would refuse that candidate outright, falling through to a
    // thinner one, a "correctly-stamped, materially worse document" failure. Relying on "no
    // shipped default contains that string" is not an option: this offline test suite cannot
    // measure it (it never fetches shipped defaults' live content) and real upstream content
    // can invalidate it at any time with no warning; a control whose correctness depends on an
    // unmeasurable claim about third-party content is not a control.
    //
    // So it checks only the LEADING portion of the (already-bounded) body: a real HTML
    // response — an error/landing page served with a 200, or an actual HTML document at a
    // `.md`-suffixed URL — has its doctype/tag at the very start; a markdown document that
    // happens to quote one somewhere in a code fence does not START with one. There is no `.md`
    // special-case and no `content-type` requirement (a server's declared content-type is not
    // trusted for this decision any more than the URL's own suffix is). It also avoids a real,
    // secondary cost of a whole-body scan: `.toLowerCase()` over up to `PRIMARY_DOC_MAX_BYTES`
    // (25 MB) is a genuine, transient ~50 MB allocation on every primary fetch.
    const head = body.trimStart().slice(0, 256).toLowerCase();
    if (head.startsWith("<!doctype html") || head.startsWith("<html")) {
      debugEvent("fetch.miss", { url, reason: "html-not-text", status: res.status, ms: Date.now() - startedAt });
      return { status: "miss", failureKind: "html-response" };
    }
    if (body.trim().length === 0) {
      debugEvent("fetch.miss", { url, reason: "empty-body", status: res.status, ms: Date.now() - startedAt });
      return { status: "miss" };
    }
    return { status: "ok", body, etag: res.headers.get("etag") ?? undefined, finalUrl: final };
  } catch (e) {
    // The one place a 404, a timeout and a DNS failure stop being distinguishable. They stay
    // one `miss` to the caller — the diagnostic line is what tells them apart.
    const failure = classifyFetchError(e);
    debugEvent("fetch.miss", {
      url,
      reason: failure.reason,
      code: failure.code,
      error: failure.message,
      ms: Date.now() - startedAt,
    });
    return { status: "miss", failureKind: failure.reason === "aborted" ? "aborted" : "network" };
  } finally {
    await Promise.allSettled(dispatchers.map((agent) => agent.destroy()));
    releaseFetchSlot();
  }
}

/** A URL-free summary of why every attempted primary candidate failed. */
export interface DocumentFetchFailure {
  kind: "not-found" | "network" | "aborted" | "html-response" | "mixed";
  candidates: number;
}

/**
 * Resolve a library's primary document: probe candidate URLs in order,
 * serving from cache within TTL, revalidating with If-None-Match when stale
 * (a 304 refreshes the TTL without re-downloading), and serving stale content
 * (flagged) when the network is unavailable.
 */
export async function getLibraryDoc(
  entry: LibraryEntry,
  opts: {
    forceRefresh?: boolean;
    /** Cache-only: the network is never attempted. */
    offline?: boolean;
    /** The caller's own cancellation (an MCP request's abort signal, when the
     *  transport exposes one); combined with the operation deadline below via `AbortSignal.any`
     *  inside `fetchUrl`, so a client that gives up actually stops the in-flight fetch. */
    signal?: AbortSignal;
    /** Test seam: overrides the DNS lookup `checkResolvedAddress` uses. Production
     *  code never sets this. */
    lookup?: AddressLookup;
    /** Propagates a discovered global strict-DNS policy to dynamically resolved entries. */
    strictDns?: boolean;
    /** Optional diagnostic after all attempted candidates fail; never affects the fetch. */
    onFailure?: (failure: DocumentFetchFailure) => void;
    /** Test seam: overrides `OPERATION_DEADLINE_MS` so a test can trigger the
     *  deadline with a short REAL wait rather than the production 60 s value — the assertion
     *  that follows is still on a request/hop COUNT, never on elapsed wall-clock time.
     *  Production code never sets this. */
    operationDeadlineMs?: number;
  } = {},
): Promise<DocResult | undefined> {
  if (entry.type === "local") {
    // Warm/refresh/doctor must never accidentally route a local entry to a URL fetch.
    const { readLocalLibrary } = await import("./local-sources.js");
    const local = readLocalLibrary(entry);
    return { content: local.sections.map((s) => `${"#".repeat(s.level || 1)} ${s.heading}\n${s.body}`).join("\n\n"),
      url: "local", finalUrl: "local", fetchedAt: new Date().toISOString(), stale: false };
  }
  const ttl = entry.ttlHours ?? DEFAULT_TTL_HOURS;
  const failures: Array<DocumentFetchFailure["kind"]> = [];
  const skippedTooLarge: string[] = [];

  if (!opts.forceRefresh) {
    for (const url of entry.urls) {
      const hit = readCache(entry.name, url, ttl);
      // `hit.meta.finalUrl` is the redirect target this same document last
      // landed on, PERSISTED from whichever fetch first observed it — a fresh cache hit makes
      // no network call at all, so this is the only way it can still be reported here.
      if (hit && !hit.stale) return { content: hit.content, url, finalUrl: hit.meta.finalUrl ?? url, fetchedAt: hit.meta.fetchedAt, stale: false };
    }
  }

  // Cache miss, stale, or forced: try the network in candidate order,
  // revalidating against any cached etag first.
  if (!opts.offline) {
    // ONE deadline for every candidate URL AND every hop within this call: created
    // here, not inside `fetchUrl`, precisely so it does NOT reset per candidate — see
    // `OPERATION_DEADLINE_MS`'s own comment for the measured worst case this closes. Combined
    // with the caller's own cancellation, when it supplied one.
    const deadline = AbortSignal.timeout(opts.operationDeadlineMs ?? OPERATION_DEADLINE_MS);
    const operationSignal = opts.signal ? AbortSignal.any([deadline, opts.signal]) : deadline;
    for (const url of entry.urls) {
      const cached = readCache(entry.name, url, ttl);
      // No origin pin here: primary URLs legitimately redirect across hosts
      // (docs.anthropic.com → platform.claude.com); redirect targets must still be https
      // on a public host (fetchUrl). A resolved entry's URLs came from package metadata, so
      // its first URL is held to that baseline as well.
      const out = await fetchUrl(url, {
        etag: cached?.meta.etag,
        etagUrl: cached?.meta.finalUrl, // the host that issued the validator
        maxBytes: PRIMARY_DOC_MAX_BYTES,
        publicFinalUrl: entry.resolved !== undefined,
        // (Tom's decision) — this entry's own opt-in covers its primary fetch and every
        // redirect hop `fetchUrl` follows for it, uniformly across every candidate URL.
        allowInternalHosts: entry.allowInternalHosts,
        strictDns: opts.strictDns ?? entry.strictDns,
        operationSignal,
        lookup: opts.lookup,
      });
      if (out.status === "not-modified" && cached) {
        // content unchanged upstream: refresh the TTL. touchCache can no-op (a concurrent
        // evict/corruption between the read above and here) — cached.meta.fetchedAt is the
        // last value this process actually knows to be true in that case. `out.finalUrl` is
        // passed through so a redirect target that changed since the last fetch (or newly
        // appeared/disappeared) is re-persisted on every revalidation, not just the first fetch.
        const touchedAt = touchCache(entry.name, url, out.finalUrl) ?? cached.meta.fetchedAt;
        // `out.finalUrl` is ALWAYS set here: `fetchUrl`'s `not-modified` return always
        // computes and sets `finalUrl` (`const final = res.url || current`), so a
        // `cached.meta.finalUrl` fallback would be unreachable on this branch and is not kept
        // as dead defensive code (`out.finalUrl ?? url` is the real fallback chain: only `url`
        // itself is reached when there was no redirect).
        return { content: cached.content, url, finalUrl: out.finalUrl ?? url, fetchedAt: touchedAt, stale: false, notModified: true,
          ...(skippedTooLarge.length > 0 ? { skippedTooLarge: [...skippedTooLarge] } : {}) };
      }
      if (out.status === "ok" && out.body !== undefined) {
        const fetchedAt = writeCache(entry.name, url, out.body, out.etag, out.finalUrl);
        return { content: out.body, url, finalUrl: out.finalUrl ?? url, fetchedAt, stale: false,
          ...(skippedTooLarge.length > 0 ? { skippedTooLarge: [...skippedTooLarge] } : {}) };
      }
      if (out.status === "too-large") skippedTooLarge.push(url);
      failures.push(out.httpStatus === 404 ? "not-found" : out.failureKind ?? "mixed");
    }
  }

  if (failures.length > 0 && opts.onFailure) {
    const first = failures[0]!; // failures.length > 0 above
    const kind = failures.every((value) => value === first) ? first : "mixed";
    // Diagnostics must never turn a fetch failure into a thrown tool error.
    try { opts.onFailure({ kind, candidates: failures.length }); } catch { /* diagnostic only */ }
  }

  // Network failed everywhere (or offline): serve stale cache if any candidate has one.
  for (const url of entry.urls) {
    const hit = readCache(entry.name, url, ttl);
    if (hit) {
      return {
        content: hit.content,
        url,
        finalUrl: hit.meta.finalUrl ?? url,
        fetchedAt: hit.meta.fetchedAt,
        stale: true,
        ...(skippedTooLarge.length > 0 ? { skippedTooLarge: [...skippedTooLarge] } : {}),
        staleNote: opts.offline
          ? `STALE: served from cache fetched ${hit.meta.fetchedAt}; offline mode, network not attempted.`
          : skippedTooLarge.length > 0
            ? `STALE: served from cache fetched ${hit.meta.fetchedAt}; no download succeeded; oversized documents were refused.`
            : `STALE: served from cache fetched ${hit.meta.fetchedAt}; all candidate URLs unreachable just now.`,
      };
    }
  }
  return undefined;
}

export type LinkedPageResult =
  | { status: "ok"; page: DocResult }
  /** Guard refusal: link outside the allowed hosts (see link-policy.ts), before or after redirects. */
  | { status: "refused" }
  /** Response exceeded LINKED_PAGE_MAX_BYTES; nothing cached. */
  | { status: "too-large" }
  /** Network / HTTP failure with nothing cached to fall back on. */
  | { status: "unavailable"; reason?: "html-response" };

/** The Accept header sent on every request `fetchLinkedPage` makes (the original
 *  attempt, and the `.md`-suffix retry below): several doc-site frameworks serve raw markdown
 *  for exactly this header on a page whose default response is the rendered HTML (MEASURED
 *  against hono.dev, motion.dev and nextjs.org's own non-tutorial pages, 2026-09-18). This does
 *  NOT cover every convention: ui.shadcn.com ignores Accept entirely and serves markdown only
 *  at the same path plus `.md` — that convention is what the retry below exists to close. */
const LINKED_PAGE_ACCEPT = "text/markdown, text/plain;q=0.9, */*;q=0.1";

/** Pathname-only `.md`-suffix retry target for `fetchLinkedPage`'s single retry, or
 *  `undefined` when `url` is unparseable or its PATHNAME already ends in `.md` (nothing useful
 *  to retry). Mutates `pathname` alone via the `URL` object — `search` and `hash` are carried
 *  through untouched on `.href`. Testing `url.endsWith(".md")` against the WHOLE href to decide
 *  whether to stop would be defeated forever by a query string or fragment
 *  (`guide?v=1` → `guide.md?v=1`, which still does not end in `.md`). This function is never
 *  used to decide whether to STOP retrying — `fetchLinkedPage` threads an explicit `isMdRetry`
 *  boolean for that — only to compute where the one permitted retry goes. */
function mdRetryUrl(url: string): string | undefined {
  try {
    const u = new URL(url);
    if (u.pathname.toLowerCase().endsWith(".md")) return undefined;
    u.pathname = `${u.pathname}.md`;
    return u.href;
  } catch {
    return undefined;
  }
}

/** Build an `ok` `LinkedPageResult` from a cache hit read at `atUrl` — the url the cache
 *  entry actually lives under (the original followed link, or its `.md`-retried variant,
 *  whichever this call is serving), never silently reported as a different url than the one
 *  the content was actually keyed under. */
function pageFromCacheHit(atUrl: string, hit: CacheHit, stale: boolean): LinkedPageResult {
  const page: DocResult = {
    content: hit.content,
    url: atUrl,
    finalUrl: hit.meta.finalUrl ?? atUrl,
    fetchedAt: hit.meta.fetchedAt,
    stale,
  };
  if (stale) page.staleNote = `STALE: served from cache fetched ${hit.meta.fetchedAt}.`;
  return { status: "ok", page };
}

/** Options for `fetchLinkedPage`'s trailing, less-commonly-set parameters. A named object,
 *  not positional parameters: `isMdRetry` is a security-relevant boolean whose only production
 *  producer is `fetchLinkedPage`'s OWN recursive call. As a bare positional `true`, inserting a
 *  new parameter anywhere before it in a future change would silently misalign that `true`
 *  onto the wrong parameter, type-checking cleanly while reintroducing an unbounded `.md`
 *  retry. A single named options object removes that whole class of risk: `isMdRetry: true`
 *  cannot be misaligned by an unrelated signature change elsewhere in this object. */
export interface FetchLinkedPageOptions {
  /** `get-docs.ts` passes one shared link-phase deadline combined with the MCP
   *  caller's cancellation. The signal stops the current redirect/retry chain and prevents
   *  later links from starting. Other callers may omit it. */
  operationSignal?: AbortSignal;
  /** Test seam: overrides the DNS lookup `checkResolvedAddress` uses. Production
   *  code never sets this. */
  lookup?: AddressLookup;
  /** True ONLY for the single, internal `.md`-suffix retry this function issues to
   *  itself; production callers never pass this. See `fetchLinkedPage`'s own doc comment for
   *  why this must be an explicit, named field and never re-derived from `url`. */
  isMdRetry?: boolean;
}

/** Fetch a single linked page (for llms.txt index files), cache-backed with the
 *  same revalidation policy. Refuses links the allowed-host policy rejects (the source
 *  document's host plus `policy.allowedHosts`; https only) both before the fetch and
 *  after redirects; refused responses are never read or cached. Without a policy this
 *  is the same-origin rule. With `offline`, the network is never attempted: cached
 *  pages (fresh or stale) are served and anything else is `unavailable`.
 *
 *  Asks for markdown via `Accept` (`LINKED_PAGE_ACCEPT`): several doc-site
 *  frameworks serve raw markdown for exactly this header on a page whose default response is
 *  rendered HTML (MEASURED against hono.dev, motion.dev and nextjs.org's own non-tutorial
 *  pages, 2026-09-18).
 *
 *  A response that is STILL not usable (`fetchUrl` returns `"miss"`: still `text/html` despite
 *  the Accept header above, a 404, or any other non-2xx/non-304 outcome) is retried EXACTLY ONCE,
 *  at `mdRetryUrl(url)`, for sites (ui.shadcn.com is the measured case) that ignore `Accept`
 *  entirely and serve markdown only at a literal `.md`-suffixed path. The retry is implemented as
 *  ONE recursive call with `isMdRetry: true` — that flag, not any inspection of `url`'s own
 *  shape, is what stops a second recursion (`if (!isMdRetry)` below). Inferring "is this the
 *  retry" from `url.endsWith(".md")` tested against the WHOLE href never matches for a followed
 *  link carrying a query string or fragment (ordinary in real `llms.txt` indexes — 31 such links
 *  were measured in hono's own cached index alone), so such a guard would never fire and the
 *  mutation would repeat forever (`guide?v=1` → `guide.md?v=1` → `guide.md.md?v=1` → ...), one
 *  fresh 20 s-timeout request per iteration, against ANY origin that answers every path with
 *  something other than a literal `.md`-suffixed exact match (any catch-all-HTML SPA fallback
 *  qualifies). Threading the flag explicitly, rather than re-deriving it from the URL, makes the
 *  recursion depth exactly one by construction regardless of what the followed link looks like —
 *  see `test/fetcher.test.ts`'s `.md`-retry fixtures (query-string, fragment and all-redirect
 *  chains against an always-HTML/always-redirect origin) for the literal proof. No
 *  `rejectHtml`-style option exists on `fetchUrl` for this: its HTML-leading-bytes guard (see the
 *  comment above, in `fetchUrl`) is already unconditional for every caller and every URL shape —
 *  including this retry — so a second, gateable flag would only create a lever to weaken it
 *  later, not close a gap that exists today.
 *
 *  The retry also does not drop the ORIGINAL url's own stale-cache fallback: when the retry
 *  itself fails too, control returns to the ORIGINAL call, which still tries `hit` (its own
 *  cache entry for `url`, not the retry's, separately keyed) before finally reporting
 *  `unavailable` — returning the retry's own (necessarily cache-miss) result directly would
 *  silently regress availability for any library holding a stale cached copy of `url` at the
 *  moment the retry was attempted.
 *
 *  Content the retry successfully fetches is cached under `mdRetryUrl(url)`, never under the
 *  ORIGINAL `url` (its own fetch never succeeds — that is the whole reason the retry exists).
 *  Consulting only `url`'s entry would let a cache warmed online for a shadcn-shaped entry
 *  (`followed: 5, dropped: 0`) serve nothing when re-run `--offline` (`followed: 0, dropped:
 *  5`). Every cache lookup in this function therefore consults BOTH `url`'s own entry
 *  and `mdRetryUrl(url)`'s, at every point this function can serve from cache (the fresh-hit
 *  check, the offline branch, and the final stale fallback) — preferring `url`'s own entry when
 *  both exist (it is the REAL url; the retry is a fallback), so offline mode (and a cache-only
 *  fresh hit) can find content that only ever got cached via the retry, exactly as online mode
 *  already could. Reported under `page.url = mdRetryUrl(url)` when serving from the retry's own
 *  entry (never re-labelled as the original `url`) — see `pageFromCacheHit`'s own comment
 *  and `get-docs.ts`'s "Followed index links:" note, which reads this
 *  same field for the same reason: a hostile origin could serve different content at the two
 *  paths, and provenance must name which one actually answered. */
export async function fetchLinkedPage(
  library: string,
  url: string,
  sourceUrl: string,
  ttlHours = DEFAULT_TTL_HOURS,
  offline = false,
  policy?: LinkPolicy,
  opts: FetchLinkedPageOptions = {},
): Promise<LinkedPageResult> {
  const { operationSignal, lookup, isMdRetry = false } = opts;
  if (!isAllowedLink(url, sourceUrl, policy)) return { status: "refused" };
  // Computed up front and consulted alongside `url`'s own cache entry at every
  // serving point below, not only inside the online retry branch. `retryUrl` is `undefined`
  // when `url`'s own pathname already ends in `.md` (this IS the retry call, or the original
  // link already pointed at a `.md` path) — `readCache` is never asked to look up `undefined`.
  const retryUrl = mdRetryUrl(url);
  const hit = readCache(library, url, ttlHours);
  const retryHit = retryUrl !== undefined ? readCache(library, retryUrl, ttlHours) : undefined;
  if (hit && !hit.stale) return pageFromCacheHit(url, hit, false);
  if (retryHit && !retryHit.stale) return pageFromCacheHit(retryUrl!, retryHit, false);
  if (offline) {
    if (hit) return pageFromCacheHit(url, hit, true);
    if (retryHit) return pageFromCacheHit(retryUrl!, retryHit, true);
    return { status: "unavailable" };
  }
  const out = await fetchUrl(url, {
    etag: hit?.meta.etag,
    etagUrl: hit?.meta.finalUrl, // the host that issued the validator
    maxBytes: LINKED_PAGE_MAX_BYTES,
    linkGuard: { sourceUrl, policy },
    accept: LINKED_PAGE_ACCEPT,
    // (Tom's decision) — a link followed from an opted-in entry's own document is
    // covered by the SAME opt-in `isAllowedLink` (above) already used to admit it into scope
    // (same-origin as `sourceUrl`, or an explicitly configured `allowedHosts` entry) — this
    // does not widen WHICH hosts a link may target, only what happens when a host already
    // admitted resolves privately.
    allowInternalHosts: policy?.allowInternalHosts,
    strictDns: policy?.strictDns,
    operationSignal,
    lookup,
  });
  if (out.status === "refused") return { status: "refused" };
  if (out.status === "too-large") return { status: "too-large" };
  if (out.status === "not-modified" && hit) {
    // See getLibraryDoc's identical comment: touchCache's no-op fallback is hit.meta.fetchedAt.
    // `out.finalUrl` re-persists a redirect target that may have changed since the last fetch.
    const touchedAt = touchCache(library, url, out.finalUrl) ?? hit.meta.fetchedAt;
    // No production caller reads `notModified` on a
    // followed page today — `get-docs.ts`'s only consumer of a `LinkedPageResult` reads
    // `.page.content`, never `.page.notModified`. Set anyway for `DocResult` symmetry with
    // `getLibraryDoc`, so a future caller that DOES need "was this followed page actually
    // re-fetched" does not have to add a fifth status variant to get it. Covered by
    // `test/fetcher.test.ts`.
    // No `hit.meta.finalUrl` middle fallback: it is unreachable here too; see getLibraryDoc's
    // identical comment above.
    return { status: "ok", page: { content: hit.content, url, finalUrl: out.finalUrl ?? url, fetchedAt: touchedAt, stale: false, notModified: true } };
  }
  if (out.status === "ok" && out.body !== undefined) {
    const fetchedAt = writeCache(library, url, out.body, out.etag, out.finalUrl);
    return { status: "ok", page: { content: out.body, url, finalUrl: out.finalUrl ?? url, fetchedAt, stale: false } };
  }
  // `out.status` here is `"miss"` (HTML-as-200, 404, or any other non-2xx/non-304
  // outcome `fetchUrl` did not already special-case above). Retry once, at the `.md`-suffixed
  // pathname, BEFORE falling back to this url's own stale cache — a fresh attempt at real
  // content beats serving something possibly much older. `isMdRetry` guards re-entry: this
  // recursive call always passes `true`, so a miss on the retry itself cannot recurse again.
  let retryReturnedHtml = false;
  if (!isMdRetry && retryUrl !== undefined) {
    const retryResult = await fetchLinkedPage(library, retryUrl, sourceUrl, ttlHours, offline, policy, { operationSignal, lookup, isMdRetry: true });
    if (retryResult.status === "ok") return retryResult;
    retryReturnedHtml = retryResult.status === "unavailable" && retryResult.reason === "html-response";
    // Retry also failed (refused / too-large / unavailable) — fall through to THIS url's own
    // stale-cache fallback below, not the retry's. See this function's doc comment.
  }
  if (hit) return pageFromCacheHit(url, hit, true);
  // The retry's OWN cache entry, consulted here too: if the retry attempt above
  // failed on THIS call (network down, or refused) but a PREVIOUS successful retry already
  // cached content under `retryUrl`, that is still genuinely available and must not be
  // reported `unavailable` just because `url`'s own entry (which may never exist at all for a
  // site like shadcn) is absent.
  if (retryHit) return pageFromCacheHit(retryUrl!, retryHit, true);
  return out.failureKind === "html-response" || retryReturnedHtml
    ? { status: "unavailable", reason: "html-response" }
    : { status: "unavailable" };
}
