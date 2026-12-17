/** Linux creates dormant tunnel devices even in a fresh network namespace. */
const DORMANT_KERNEL_DEVICES = new Set(["tunl0", "gre0", "gretap0", "erspan0", "ip_vti0", "ip6_vti0", "sit0", "ip6tnl0", "ip6gre0"]);

/** Fail closed on unknown devices or any route using a non-loopback device. */
export function isolatedLinuxDevices(devicesText: string, ipv4Routes: string, ipv6Routes: string): boolean {
  const lines = devicesText.trim().split("\n");
  if (lines.length < 3 || !lines[0]!.includes("Inter-") || !lines[1]!.includes("face")) return false;
  const devices = lines.slice(2).map((line) => line.slice(0, line.indexOf(":")).trim());
  if (!devices.includes("lo") || devices.some((device) => device !== "lo" && !DORMANT_KERNEL_DEVICES.has(device))) return false;
  const v4 = ipv4Routes.trim().split("\n");
  if (!v4[0]?.startsWith("Iface")) return false;
  if (v4.slice(1).some((line) => line.trim().split(/\s+/)[0] !== "lo")) return false;
  // Unlike IPv4, /proc/net/ipv6_route has no header. Even a tunnel route with no
  // assigned address is rejected; only loopback-local IPv6 routing is permitted.
  for (const line of ipv6Routes.trim().split("\n").filter(Boolean)) {
    const fields = line.trim().split(/\s+/);
    if (fields.length !== 10 || fields.at(-1) !== "lo") return false;
  }
  return true;
}
import { createServer } from "node:net";


/** Kernel-level unsupported errors only; permission/bind failures do not prove isolation. */
export function kernelIpv6Unavailable(): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", (error: NodeJS.ErrnoException) => resolve(error.code === "EAFNOSUPPORT" || error.code === "EPROTONOSUPPORT"));
    server.listen({ host: "::", port: 0 }, () => server.close(() => resolve(false)));
  });
}

/** A missing IPv6 route table is acceptable only when the kernel cannot provide IPv6. */
export async function isolatedLinuxProcfs(
  read: (path: string) => string,
  hasAssignedIpv6: boolean,
  ipv6Unavailable: () => Promise<boolean>,
): Promise<boolean> {
  try {
    const devices = read("/proc/self/net/dev");
    const ipv4 = read("/proc/self/net/route");
    let ipv6: string;
    try { ipv6 = read("/proc/self/net/ipv6_route"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || hasAssignedIpv6 || !await ipv6Unavailable()) return false;
      ipv6 = "";
    }
    return isolatedLinuxDevices(devices, ipv4, ipv6);
  } catch { return false; }
}
