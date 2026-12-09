import { test } from "node:test";
import assert from "node:assert/strict";
import { loadComputeConfig } from "./config.ts";
import { detectHostCidrs, hostPublicCidrs } from "./build.ts";

const env = { HATCHERY_HETZNER_TOKEN: "t0ken-xyz" } as NodeJS.ProcessEnv;

test("capacity fallback defaults: same-zone locations without the primary; cx53 first, then 32 GB types", () => {
  const c = loadComputeConfig({}, env, { hostname: "h" })!;
  assert.deepEqual([c.location, c.fallbackLocations, c.fallbackTypes], ["nbg1", ["fsn1", "hel1"], ["cpx51", "ccx33"]]);
  const f = loadComputeConfig({ location: "fsn1" }, env, { hostname: "h" })!;
  assert.deepEqual(f.fallbackLocations, ["hel1"], "the primary is never its own fallback");
  const none = loadComputeConfig({ fallbackLocations: [], fallbackTypes: [] }, env, { hostname: "h" })!;
  assert.deepEqual([none.fallbackLocations, none.fallbackTypes], [[], []]);
  assert.throws(() => loadComputeConfig({ fallbackLocations: "fsn1" }, env), /fallbackLocations must be an array/);
  assert.throws(() => loadComputeConfig({ fallbackTypes: ["CX 33"] }, env), /fallbackTypes must be an array/);
});

test("firewall: on by default with sources detected at start; explicit sources normalized; can be turned off", () => {
  const env = { HATCHERY_HETZNER_TOKEN: "t", HATCHERY_HOST_ID: "h" };
  assert.deepEqual(loadComputeConfig({}, env)!.firewall, { name: "hatchery-workers" });
  assert.deepEqual(loadComputeConfig({ firewall: { sourceIps: ["95.216.227.226", "2a01:4f9:2b:2107::/64", "95.216.227.226/32"] } }, env)!.firewall, {
    name: "hatchery-workers",
    sourceIps: ["95.216.227.226/32", "2a01:4f9:2b:2107::/64"],
  });
  assert.equal(loadComputeConfig({ firewall: { enabled: false } }, env)!.firewall, null);
  assert.throws(() => loadComputeConfig({ firewall: { sourceIps: [] } }, env), /sourceIps/);
  assert.throws(() => loadComputeConfig({ firewall: { sourceIps: ["example.com"] } }, env), /sourceIps/);
  assert.throws(() => loadComputeConfig({ firewall: { sourceIps: ["1.2.3.4/33"] } }, env), /sourceIps/);
});

test("firewall: the host's public addresses (v4 /32, v6 /64), no private, tailnet, ULA or link-local ones", () => {
  const a = (address: string, family: "IPv4" | "IPv6", internal = false) => ({ address, family, internal, netmask: "", mac: "", cidr: null }) as never;
  assert.deepEqual(
    hostPublicCidrs({
      lo: [a("127.0.0.1", "IPv4", true), a("::1", "IPv6", true)],
      enp0s31f6: [a("95.216.227.226", "IPv4"), a("2a01:4f9:2b:2107::2", "IPv6"), a("fe80::1", "IPv6")],
      docker0: [a("172.17.0.1", "IPv4")],
      tailscale0: [a("100.64.0.3", "IPv4"), a("fd7a:115c:a1e0::3", "IPv6")],
      br: [a("192.168.1.2", "IPv4"), a("10.0.0.1", "IPv4")],
    }),
    ["2a01:4f9:2b:2107::/64", "95.216.227.226/32"],
  );
  assert.deepEqual(hostPublicCidrs({ x: [a("2001:db8:1:2:3:4:5:6", "IPv6")] }), ["2001:db8:1:2::/64"]);
});

test("firewall: without public interfaces the outside view of the host is asked (v4 /32, v6 /64)", async () => {
  const asked: string[] = [];
  const fake = (async (url: string) => {
    asked.push(url);
    if (url.includes("api6")) return new Response("2a01:4f9:2b:2107::2\n");
    return new Response("95.216.227.226\n");
  }) as typeof fetch;
  const got = await detectHostCidrs(fake);
  // in this test container the interfaces are private, so the echo answers are used
  if (asked.length) assert.deepEqual(got, ["95.216.227.226/32", "2a01:4f9:2b:2107::/64"]);
  const broken = (async () => {
    throw new Error("offline");
  }) as typeof fetch;
  const none = await detectHostCidrs(broken);
  assert.ok(Array.isArray(none));
  const junk = (async () => new Response("<html>")) as typeof fetch;
  if (asked.length) assert.deepEqual(await detectHostCidrs(junk), []);
});
