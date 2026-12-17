import { expect, it } from "vitest";
import { isolatedLinuxDevices } from "./helpers/network-isolation.js";
const dev = (...names: string[]) => "Inter-| Receive | Transmit\n face |bytes packets|bytes packets\n" + names.map((name) => `${name}: 0 0 0 0`).join("\n");
const v4 = "Iface\tDestination\tGateway\tFlags\n";
const v6 = "00000000000000000000000000000001 80 00000000000000000000000000000000 00 00000000000000000000000000000000 00000000 00000000 00000000 00000001 lo\n";
it("accepts loopback with only unrouted kernel-created tunnel placeholders", () => {
  expect(isolatedLinuxDevices(dev("lo", "gre0", "gretap0", "ip6tnl0", "tunl0"), v4, v6)).toBe(true);
});
it("accepts the ordinary loopback-only namespace", () => expect(isolatedLinuxDevices(dev("lo"), v4, v6)).toBe(true));
it.each(["eth0", "en0", "tap0", "gre1"])("rejects unexpected %s even without addresses or routes", (name) => expect(isolatedLinuxDevices(dev("lo", name), v4, v6)).toBe(false));
it("rejects routes through tunnel devices for either IP family", () => {
  expect(isolatedLinuxDevices(dev("lo", "gre0"), v4 + "gre0 00000000 00000000 0001", v6)).toBe(false);
  expect(isolatedLinuxDevices(dev("lo", "gre0"), v4, v6.replace(/lo\n$/, "gre0\n"))).toBe(false);
});
it("rejects missing or malformed kernel records", () => {
  expect(isolatedLinuxDevices("", v4, v6)).toBe(false);
  expect(isolatedLinuxDevices(dev("lo"), "", v6)).toBe(false);
  expect(isolatedLinuxDevices(dev("lo"), v4, "bad route")).toBe(false);
  expect(isolatedLinuxDevices(dev("gre0"), v4, v6)).toBe(false);
});
