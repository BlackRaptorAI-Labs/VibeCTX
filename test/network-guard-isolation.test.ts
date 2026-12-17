import { readFileSync } from "node:fs";
import { networkInterfaces, platform } from "node:os";
import { expect, it } from "vitest";
import { isolatedLinuxProcfs, kernelIpv6Unavailable } from "./helpers/network-isolation.js";

it("The hosted full suite has only loopback interfaces and runs as a normal user", async () => {
  const interfaces = Object.values(networkInterfaces()).flat().filter((address) => address !== undefined);
  expect(interfaces.some((address) => address.internal && address.address === "127.0.0.1")).toBe(true);
  if ((process.env.GITHUB_ACTIONS === "true" && platform() === "linux")
    || process.env.VIBECTX_REQUIRE_NETWORK_ISOLATION === "1") {
    expect(interfaces.filter((address) => !address.internal)).toEqual([]);
    if (platform() === "linux") {
      // proc exposes this process's network namespace; inherited sysfs can still describe
      // the namespace in which it was mounted before unshare.
      expect(await isolatedLinuxProcfs(
        (path) => readFileSync(path, "utf8"),
        interfaces.some((address) => address.family === "IPv6"),
        kernelIpv6Unavailable,
      )).toBe(true);
    }
    expect(process.getuid?.()).not.toBe(0);
  }
});
