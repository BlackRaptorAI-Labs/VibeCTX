import { expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { isolatedLinuxProcfs } from "./helpers/network-isolation.js";

const devices = "Inter-| Receive\n face | bytes\n lo: 0\n tunl0: 0\n";
const ipv4 = "Iface Destination Gateway Flags\n";
const ipv6 = "0 0 0 0 0 0 0 0 0 lo\n";
const cases = [
  { code: "ENOENT", assigned: false, unavailable: true, expected: true },
  { code: "ENOENT", assigned: true, unavailable: true, expected: false },
  { code: "ENOENT", assigned: false, unavailable: false, expected: false },
  { code: "EACCES", assigned: false, unavailable: true, expected: false },
  { code: "EIO", assigned: false, unavailable: true, expected: false },
  { code: "", assigned: true, unavailable: false, expected: true },
];

it.each(cases)("handles absent IPv6 procfs fail-closed: %j", async (fixture) => {
  const unavailable = vi.fn(async () => fixture.unavailable);
  const read = (path: string) => {
    if (path.endsWith("/dev")) return devices;
    if (path.endsWith("/route")) return ipv4;
    if (fixture.code) throw Object.assign(new Error("procfs read failed"), { code: fixture.code });
    return ipv6;
  };
  expect(await isolatedLinuxProcfs(read, fixture.assigned, unavailable)).toBe(fixture.expected);
  if (fixture.code !== "ENOENT" || fixture.assigned) expect(unavailable).not.toHaveBeenCalled();
});

it("does not excuse a non-loopback IPv4 route when IPv6 is unavailable", async () => {
  expect(await isolatedLinuxProcfs((path) => {
    if (path.endsWith("/dev")) return devices;
    if (path.endsWith("/route")) return ipv4 + "tunl0 00000000\n";
    throw Object.assign(new Error("missing"), { code: "ENOENT" });
  }, false, async () => true)).toBe(false);
});

const python = process.platform === "darwin" && existsSync("/opt/homebrew/bin/python3") ? "/opt/homebrew/bin/python3" : "/usr/bin/python3";
it.skipIf(!existsSync(python))("aligns the Python installer probe with the strict suite's missing-procfs policy", () => {
  const script = `import errno,json,runpy,sys
p=runpy.run_path(sys.argv[1]); cases=json.loads(sys.argv[2]); results=[]
for f in cases:
 def read(path):
  if path.endswith('/dev'): return ${JSON.stringify(devices)}
  if path.endswith('/route'): return ${JSON.stringify(ipv4)}
  if f['code']: raise OSError(getattr(errno,f['code']), 'procfs read failed')
  return ${JSON.stringify(ipv6)}
 results.append(p['isolated_linux_procfs'](read,f['assigned'],lambda:f['unavailable']))
print(json.dumps(results))
`;
  const actual = execFileSync(python, ["-c", script, resolve("scripts/check-network-isolation.py"), JSON.stringify(cases)], { encoding: "utf8" });
  expect(JSON.parse(actual)).toEqual(cases.map((fixture) => fixture.expected));
});
