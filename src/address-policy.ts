import { promises as dnsPromises } from "node:dns";
import { isIP } from "node:net";

/** Resolve once, validate every answer, and return the addresses the transport must use.
 * Hostname policy remains a separate textual check. Successful lookups are pinned; failed lookups retain the existing runtime fallback unless
 * strictDns is enabled. That fallback cannot pin an address and retains the documented risk.
 */
/** One resolved address, in the shape `node:dns`'s `lookup(host, { all: true })` already
 *  returns — kept as its own type so a test can inject a double with no dependency on `dns`
 *  itself. */
export interface ResolvedAddress {
  address: string;
  family: number;
}

/** Injectable seam (tests only; production code never sets this) — same shape as
 *  `dns.promises.lookup(hostname, { all: true })`. */
export type AddressLookup = (hostname: string) => Promise<ResolvedAddress[]>;

/** Maximum time spent waiting for the OS resolver before refusing a request. */
export const ADDRESS_LOOKUP_TIMEOUT_MS = 2000;

async function defaultLookup(hostname: string): Promise<ResolvedAddress[]> {
  return dnsPromises.lookup(hostname, { all: true });
}

/** A bounded OS lookup; undefined represents failure, timeout, or an empty answer. */
async function resolve(hostname: string, lookup: AddressLookup): Promise<ResolvedAddress[] | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<ResolvedAddress[] | undefined>((resolveTimeout) => {
      timer = setTimeout(() => resolveTimeout(undefined), ADDRESS_LOOKUP_TIMEOUT_MS);
      timer.unref?.();
    });
    const result = await Promise.race([lookup(hostname), timeout]);
    return result && result.length > 0 ? result : undefined;
  } catch {
    return undefined;
  } finally {
    // Tidiness: the timer is `unref()`'d so it would be harmless left pending, but
    // clearing it explicitly once the lookup wins the race means
    // nothing is left scheduled at all, not merely something that cannot keep the process alive.
    clearTimeout(timer);
  }
}

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function ipv4Octets(address: string): [number, number, number, number] | undefined {
  const m = IPV4_RE.exec(address);
  if (!m) return undefined;
  const parts = m.slice(1, 5).map(Number);
  if (parts.some((p) => p > 255)) return undefined;
  return parts as [number, number, number, number];
}

/**
 * RFC1918 private ranges, loopback (127.0.0.0/8), link-local (169.254.0.0/16, RFC3927), the
 * unspecified/"this network" range (0.0.0.0/8), Shared Address Space / CGNAT (100.64.0.0/10,
 * RFC6598) and the IETF Protocol Assignments block (192.0.0.0/24, RFC6890) — the IPv4 half of
 * the core list ("private, loopback, or link-local"), plus two not-globally-reachable ranges
 * from the IANA special-purpose-address registry: 100.64.0.0/10 is not a
 * theoretical gap — Alibaba Cloud's own instance-metadata endpoint is `100.100.100.200`,
 * squarely inside it, and would otherwise pass unrefused. 192.0.0.0/24 likewise — Oracle
 * Cloud's metadata endpoint is `192.0.0.192`.
 */
export function isPrivateIPv4(address: string): boolean {
  const o = ipv4Octets(address);
  if (!o) return false;
  const [a, b, c] = o;
  if (a === 127) return true; // loopback
  if (a === 10) return true; // RFC1918
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24, IETF Protocol Assignments (RFC6890) — e.g. Oracle Cloud metadata (192.0.0.192)
  if (a === 169 && b === 254) return true; // link-local
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10, Shared Address Space / CGNAT (RFC6598) — e.g. Alibaba Cloud metadata (100.100.100.200)
  if (a === 0) return true; // "this network"
  // The rest of the IANA special-purpose registry that is never a
  // public documentation host. 198.18.0.0/15 matters most in practice: VPN and proxy clients
  // hand out "fake-IP" answers from it that route to local services.
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15, benchmarking (RFC2544)
  if (a >= 224 && a <= 239) return true; // 224.0.0.0/4, multicast
  if (a >= 240) return true; // 240.0.0.0/4 reserved, incl. 255.255.255.255 broadcast
  if (a === 192 && b === 0 && c === 2) return true; // TEST-NET-1 (RFC5737)
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  return false;
}

/** Expand any valid textual IPv6 address (`::` compression, an embedded trailing IPv4 literal)
 *  to its eight lowercase, zero-padded hextets, or `undefined` if it does not parse. Zone IDs
 *  (`%eth0`) are stripped first — they select an interface, they are not part of the address. */
export function expandIPv6(raw: string): string[] | undefined {
  const address = raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
  const zoneIdx = address.indexOf("%");
  const a = (zoneIdx === -1 ? address : address.slice(0, zoneIdx)).toLowerCase();
  if (!/^[0-9a-f:.]+$/.test(a)) return undefined;
  const dcIdx = a.indexOf("::");
  if (a.indexOf("::", dcIdx + 1) !== -1) return undefined; // more than one "::"
  const head = dcIdx === -1 ? a : a.slice(0, dcIdx);
  const tail = dcIdx === -1 ? "" : a.slice(dcIdx + 2);
  const headParts = head === "" ? [] : head.split(":");
  const tailParts = tail === "" ? [] : tail.split(":");
  // An embedded IPv4 tail (`::ffff:127.0.0.1`) becomes two hextets.
  const ipv4Parts = dcIdx === -1 ? headParts : tailParts;
  const last = ipv4Parts[ipv4Parts.length - 1];
  if (last !== undefined && last.includes(".")) {
    const v4 = ipv4Octets(last);
    if (!v4) return undefined;
    ipv4Parts.pop();
    ipv4Parts.push(((v4[0] << 8) | v4[1]).toString(16));
    ipv4Parts.push(((v4[2] << 8) | v4[3]).toString(16));
  }
  const known = headParts.length + tailParts.length;
  if (dcIdx === -1) {
    if (known !== 8) return undefined;
  } else if (known > 7) {
    return undefined; // "::" must stand for at least one group
  }
  const missing = 8 - known;
  const zeros = dcIdx === -1 ? [] : Array<string>(missing).fill("0");
  const groups = [...headParts, ...zeros, ...tailParts];
  if (groups.length !== 8) return undefined;
  for (const g of groups) if (g.length === 0 || g.length > 4 || !/^[0-9a-f]{1,4}$/.test(g)) return undefined;
  return groups.map((g) => g.padStart(4, "0"));
}

/**
 * Loopback (`::1`), the unspecified address (`::`), unique-local (`fc00::/7` — RFC4193, the
 * IPv6 analogue of RFC1918), link-local (`fe80::/10`, RFC4291) and an IPv4-mapped address
 * (`::ffff:0:0/96`) whose EMBEDDED v4 address is itself private — the IPv6 half of the core
 * list, including the ranges most implementations forget.
 */
/** Two hextets (each `"XXXX"`, lowercase hex) read as a big-endian 32-bit value and rendered
 *  as a dotted-quad — the shared decoder every embedded-IPv4 form below uses. */
function hextetsToV4(hi: string, lo: string): string {
  return [parseInt(hi.slice(0, 2), 16), parseInt(hi.slice(2, 4), 16), parseInt(lo.slice(0, 2), 16), parseInt(lo.slice(2, 4), 16)].join(".");
}

/** `hextetsToV4` after XOR-ing each hextet with `0xffff` first — Teredo's own obfuscation
 *  (RFC4380 §4: the client's real external address is never written in the clear). */
function obfuscatedHextetsToV4(hi: string, lo: string): string {
  return hextetsToV4((parseInt(hi, 16) ^ 0xffff).toString(16).padStart(4, "0"), (parseInt(lo, 16) ^ 0xffff).toString(16).padStart(4, "0"));
}

/**
 * Loopback (`::1`), the unspecified address (`::`), unique-local (`fc00::/7` — RFC4193, the
 * IPv6 analogue of RFC1918), link-local (`fe80::/10`, RFC4291), and every address FORM that
 * carries an embedded IPv4 address — refused when that EMBEDDED address is itself private:
 * IPv4-mapped (`::ffff:0:0/96`), the deprecated IPv4-compatible form (`::a.b.c.d`, RFC4291
 * §2.5.5.1 — distinct from the mapped form only in that byte 10-11 is `0x0000` rather than
 * `0xffff`), NAT64 (`64:ff9b::/96`, RFC6052 — a DNS64 resolver on a NAT64 network SYNTHESIZES
 * exactly this shape for an IPv4-only name, which is what makes this range security-relevant
 * rather than a networking curiosity: on such a network, resolving `127.0.0.1.nip.io` yields
 * `64:ff9b::7f00:1`, the same loopback bypass one layer down), 6to4 (`2002::/16`, RFC3056 —
 * bits 16-47) and Teredo (`2001::/32`, RFC4380 — bits 96-127, XOR-obfuscated, `hextetsToV4`'s
 * own sibling decodes it). Plus NAT64's LOCAL-USE prefix (`64:ff9b:1::/48`, RFC8215), refused
 * unconditionally rather than decoded — RFC6052's embedding algorithm for a non-/96 prefix
 * length reserves a variable-position all-zero byte that differs by prefix length, and this
 * whole /48 is reserved for local NAT64 use only (never a legitimate public documentation
 * site), so a precise per-address decode buys nothing a blanket refusal of the prefix does not
 * already give more simply. These forms matter because NAT64 and 6to4/Teredo can
 * each synthesize or encapsulate a private v4 address behind what LOOKS like an ordinary global
 * IPv6 address, which is exactly the class of gap this module exists to close for IPv4.
 */
export function isPrivateIPv6(address: string): boolean {
  const groups = expandIPv6(address);
  if (!groups) return false;
  if (groups.every((g) => g === "0000")) return true; // "::" — unspecified, never a fetch target
  if (groups.slice(0, 7).every((g) => g === "0000") && groups[7] === "0001") return true; // ::1
  // IPv4-mapped (::ffff:a.b.c.d, groups[5]="ffff") and the deprecated IPv4-compatible form
  // (::a.b.c.d, groups[5]="0000") share one shape (groups[0..4] all zero) and differ only in
  // that one hextet; no real global-unicast address (2000::/3) can ever have groups[0]="0000",
  // so treating both the same way carries no false-positive risk against real public traffic.
  if (groups.slice(0, 5).every((g) => g === "0000") && (groups[5] === "ffff" || groups[5] === "0000")) {
    return isPrivateIPv4(hextetsToV4(groups[6]!, groups[7]!));
  }
  // IPv4-translated ::ffff:0:a.b.c.d (RFC 2765).
  if (groups.slice(0, 4).every((g) => g === "0000") && groups[4] === "ffff" && groups[5] === "0000") {
    return isPrivateIPv4(hextetsToV4(groups[6]!, groups[7]!));
  }
  // NAT64 64:ff9b::/96 (RFC6052) — groups[0..1] fixed, groups[2..5] zero, v4 embedded plainly.
  if (groups[0] === "0064" && groups[1] === "ff9b" && groups.slice(2, 6).every((g) => g === "0000")) {
    return isPrivateIPv4(hextetsToV4(groups[6]!, groups[7]!));
  }
  // NAT64 local-use 64:ff9b:1::/48 (RFC8215) — reserved for local NAT64 only; refused outright.
  if (groups[0] === "0064" && groups[1] === "ff9b" && groups[2] === "0001") return true;
  // 6to4 2002::/16 (RFC3056) — v4 embedded in bits 16-47 (groups[1], groups[2]).
  if (groups[0] === "2002") return isPrivateIPv4(hextetsToV4(groups[1]!, groups[2]!));
  // Teredo 2001:0000::/32 (RFC4380) — client's real v4 embedded, XOR-obfuscated, in bits 96-127.
  if (groups[0] === "2001" && groups[1] === "0000") return isPrivateIPv4(obfuscatedHextetsToV4(groups[6]!, groups[7]!));
  // ISATAP interface identifiers carry IPv4 in the final 32 bits (RFC 5214).
  if ((groups[4] === "0000" || groups[4] === "0200") && groups[5] === "5efe"
      && isPrivateIPv4(hextetsToV4(groups[6]!, groups[7]!))) return true;
  const first = parseInt(groups[0]!, 16);
  if (first >= 0xfc00 && first <= 0xfdff) return true; // unique-local fc00::/7
  if (first >= 0xfe80 && first <= 0xfebf) return true; // link-local fe80::/10
  // Deprecated site-local (still routed locally by some stacks),
  // multicast, and the documentation prefix.
  if (first >= 0xfec0 && first <= 0xfeff) return true; // site-local fec0::/10 (RFC3879)
  if (first >= 0xff00) return true; // multicast ff00::/8
  if (groups[0] === "2001" && groups[1] === "0db8") return true; // documentation 2001:db8::/32 (RFC3849)
  return false;
}

/** `family` as `node:dns` reports it: `4` or `6` (never the string form some older Node
 *  typings still describe — this codebase's engines range only ever returns the number). */
export function isPrivateAddress(address: string, family: number): boolean {
  return family === 6 ? isPrivateIPv6(address) : isPrivateIPv4(address);
}

export type AddressCheckResult =
  | { ok: true; address?: ResolvedAddress; addresses?: ResolvedAddress[] }
  | { ok: false; reason: string };

export interface AddressCheckOptions {
  /** Tom's decision — a private/loopback/link-local/unique-local
   *  answer is ACCEPTED, not refused, when true: the entry's own primary fetch, its redirect
   *  hops, and links followed from its documents. Absent/false: any private answer is refused,
   *  whatever the hostname text says. */
  allowInternalHosts?: boolean;
  /** Opt-in refusal on DNS failure; unset/false retains the existing fallback. */
  strictDns?: boolean;
  /** Test seam; production code never sets this. */
  lookup?: AddressLookup;
}

/** Check every answer before returning the complete set for a pinned connection. */
export async function checkResolvedAddress(hostname: string, opts: AddressCheckOptions = {}): Promise<AddressCheckResult> {
  const results = await resolve(hostname, opts.lookup ?? defaultLookup);
  if (results === undefined) {
    if (opts.strictDns) {
      return { ok: false, reason: `DNS lookup for "${hostname}" failed, returned no addresses, or timed out (strict DNS is enabled)` };
    }
    return { ok: true }; // existing fail-open fallback; no checked address to pin
  }
  for (const r of results) {
    if (isIP(r.address) !== r.family || (r.family !== 4 && r.family !== 6)) {
      return { ok: false, reason: `DNS lookup for "${hostname}" returned an invalid address` };
    }
    if (isPrivateAddress(r.address, r.family) && !opts.allowInternalHosts) {
      return { ok: false, reason: `"${hostname}" resolves to ${r.address}, a private, loopback or link-local address` };
    }
  }
  return { ok: true, address: results[0], addresses: results };
}
