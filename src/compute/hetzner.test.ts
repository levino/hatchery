import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { HetznerApiError, HetznerProvider, classifyCreateError, firewallRules, labelValue, labelSelector } from "./hetzner.ts";

const TOKEN = "secret-token-abc123";

interface Seen {
  method: string;
  url: string;
  auth: string | undefined;
  body: string;
}

type Handler = (req: Seen) => { status: number; body?: unknown };

let handler: Handler = () => ({ status: 500 });
let seen: Seen[] = [];

const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const s: Seen = { method: req.method ?? "", url: req.url ?? "", auth: req.headers.authorization, body };
    seen.push(s);
    if (s.auth !== `Bearer ${TOKEN}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { code: "unauthorized", message: "bad token" } }));
      return;
    }
    const out = handler(s);
    res.writeHead(out.status, { "Content-Type": "application/json" });
    res.end(out.body === undefined ? "" : JSON.stringify(out.body));
  });
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
after(() => server.close());

beforeEach(() => {
  seen = [];
});

function provider(token = TOKEN): HetznerProvider {
  return new HetznerProvider({ token, location: "nbg1", baseUrl, retryDelayMs: 1 });
}

function serverType(name: string, opts: Partial<Record<string, unknown>> = {}) {
  return {
    name,
    cores: 4,
    memory: 16,
    disk: 160,
    cpu_type: "dedicated",
    architecture: "x86",
    deprecated: false,
    deprecation: null,
    prices: [
      { location: "fsn1", price_hourly: { net: "0.01", gross: "0.0119" } },
      { location: "nbg1", price_hourly: { net: "0.03", gross: "0.0357" } },
    ],
    locations: [
      { name: "fsn1", deprecation: null },
      { name: "nbg1", deprecation: null },
    ],
    ...opts,
  };
}

test("offers: paginates, maps, filters and sorts by price", async () => {
  handler = (req) => {
    const u = new URL(req.url, "http://x");
    assert.equal(u.pathname, "/v1/server_types");
    assert.equal(u.searchParams.get("per_page"), "50");
    if (u.searchParams.get("page") === "1") {
      return {
        status: 200,
        body: {
          server_types: [
            serverType("ccx23"),
            serverType("old", { deprecated: true }),
            serverType("old2", { deprecation: { announced: "2024-01-01" } }),
          ],
          meta: { pagination: { page: 1, next_page: 2 } },
        },
      };
    }
    return {
      status: 200,
      body: {
        server_types: [
          serverType("cax11", {
            cores: 2,
            memory: 4,
            disk: 40,
            cpu_type: "shared",
            architecture: "arm",
            prices: [{ location: "nbg1", price_hourly: { net: "0.005", gross: "0.0060" } }],
            locations: [{ name: "nbg1", deprecation: null }],
          }),
          serverType("fsn-only", { prices: [{ location: "fsn1", price_hourly: { net: "1", gross: "1" } }] }),
          // Priced for nbg1 but deprecated there (Hetzner answers 422 on create).
          serverType("cpx11", {
            locations: [
              { name: "fsn1", deprecation: null },
              { name: "nbg1", deprecation: { announced: "2025-01-01", unavailable_after: "2025-04-01" } },
            ],
          }),
          // Priced for nbg1 but no location entry for it.
          serverType("noloc", { locations: [{ name: "fsn1", deprecation: null }] }),
          // Disk too small for the docker-ce image.
          serverType("cpx02", { disk: 20 }),
        ],
        meta: { pagination: { page: 2, next_page: null } },
      },
    };
  };
  const offers = await provider().offers();
  assert.equal(seen.length, 2);
  assert.deepEqual(offers, [
    { type: "cax11", cores: 2, ramGb: 4, diskGb: 40, eurPerHour: 0.006, arch: "arm", cpuType: "shared", locations: ["nbg1"] },
    { type: "ccx23", cores: 4, ramGb: 16, diskGb: 160, eurPerHour: 0.0357, arch: "x86", cpuType: "dedicated", locations: ["fsn1", "nbg1"] },
  ]);
});

test("offers: minDiskGb is configurable; types without a locations array fall back to prices", async () => {
  handler = () => ({
    status: 200,
    body: {
      server_types: [serverType("small", { disk: 20 }), serverType("legacy", { locations: undefined })],
      meta: { pagination: { page: 1, next_page: null } },
    },
  });
  const p = new HetznerProvider({ token: TOKEN, location: "nbg1", baseUrl, retryDelayMs: 1, minDiskGb: 10 });
  assert.deepEqual((await p.offers()).map((o) => o.type).sort(), ["legacy", "small"]);
});

test("create: posts the expected body and returns id + ipv4", async () => {
  handler = (req) => {
    assert.equal(req.method, "POST");
    assert.equal(req.url, "/v1/servers");
    assert.deepEqual(JSON.parse(req.body), {
      name: "hc-x-1",
      server_type: "cx22",
      image: "docker-ce",
      location: "nbg1",
      user_data: "#cloud-config\n",
      labels: { "hatchery.managed": "true" },
      start_after_create: true,
      public_net: { enable_ipv4: true, enable_ipv6: true },
    });
    return {
      status: 201,
      body: { server: { id: 42, public_net: { ipv4: { ip: "1.2.3.4" }, ipv6: { ip: "2001:db8::/64" } } } },
    };
  };
  const r = await provider().create({
    name: "hc-x-1",
    type: "cx22",
    image: "docker-ce",
    userData: "#cloud-config\n",
    labels: { "hatchery.managed": "true" },
  });
  assert.deepEqual(r, { id: "42", ip: "1.2.3.4" });
});

test("create: spec.location overrides the configured one; Hetzner errors keep status + code", async () => {
  handler = (req) => {
    assert.equal(JSON.parse(req.body).location, "hel1");
    return { status: 412, body: { error: { code: "resource_unavailable", message: "no capacity" } } };
  };
  await assert.rejects(
    provider().create({ name: "n", type: "cx43", image: "i", userData: "", labels: {}, location: "hel1" }),
    (err: unknown) => err instanceof HetznerApiError && err.status === 412 && err.code === "resource_unavailable" && classifyCreateError(err) === "capacity",
  );
});

test("classifyCreateError maps Hetzner codes", () => {
  const e = (status: number, code: string, message = "") => Object.assign(new Error(message), { status, code });
  assert.equal(classifyCreateError(e(412, "resource_unavailable")), "capacity");
  assert.equal(classifyCreateError(e(503, "resource_unavailable")), "capacity");
  assert.equal(classifyCreateError(e(412, "placement_error")), "capacity");
  assert.equal(classifyCreateError(e(503, "", "no capacity")), "capacity");
  assert.equal(classifyCreateError(e(503, "service_error")), "other", "provider fault, may have created the server");
  assert.equal(classifyCreateError(e(403, "resource_limit_exceeded", "shared core limit exceeded")), "limit");
  assert.equal(classifyCreateError(e(403, "server_limit_exceeded")), "limit");
  assert.equal(classifyCreateError(e(403, "primary_ip_limit_exceeded")), "limit");
  assert.equal(classifyCreateError(e(429, "rate_limit_exceeded")), "other");
  assert.equal(classifyCreateError(e(422, "invalid_input", "unsupported location for server type")), "location");
  assert.equal(classifyCreateError(e(401, "unauthorized")), "other");
  assert.equal(classifyCreateError(new Error("socket hang up")), "other");
  assert.equal(classifyCreateError(null), "other");
});

test("list: carries cores / cpu kind of the server type (project core usage)", async () => {
  handler = () => ({
    status: 200,
    body: {
      servers: [
        { id: 1, name: "a", status: "running", created: "2026-01-01T00:00:00Z", labels: {}, server_type: { name: "cx43", cores: 8, cpu_type: "shared" }, public_net: { ipv4: { ip: "1.1.1.1" }, ipv6: null } },
      ],
      meta: { pagination: { next_page: null } },
    },
  });
  const [m] = await provider().list({});
  assert.equal(m.cores, 8);
  assert.equal(m.cpuType, "shared");
});

test("create: falls back to ::1 of the IPv6 network", async () => {
  handler = () => ({
    status: 201,
    body: { server: { id: 7, public_net: { ipv4: null, ipv6: { ip: "2001:db8:1::/64" } } } },
  });
  const r = await provider().create({ name: "n", type: "t", image: "i", userData: "", labels: {} });
  assert.deepEqual(r, { id: "7", ip: "2001:db8:1::1" });
});

test("destroy: DELETE, and 404 resolves", async () => {
  handler = () => ({ status: 200, body: { action: {} } });
  await provider().destroy("42");
  assert.equal(seen[0].method, "DELETE");
  assert.equal(seen[0].url, "/v1/servers/42");

  handler = () => ({ status: 404, body: { error: { code: "not_found", message: "server not found" } } });
  await provider().destroy("43");
});

test("destroy: other errors reject", async () => {
  handler = () => ({ status: 403, body: { error: { code: "forbidden", message: "nope" } } });
  await assert.rejects(provider().destroy("1"), /HTTP 403/);
});

test("list: encodes the label selector, paginates and maps", async () => {
  handler = (req) => {
    const u = new URL(req.url, "http://x");
    assert.ok(req.url.includes("label_selector=hatchery.managed%3D%3Dtrue%2Chatchery.host%3D%3Dlevin-dev"));
    assert.equal(u.searchParams.get("label_selector"), "hatchery.managed==true,hatchery.host==levin-dev");
    const page = u.searchParams.get("page");
    const mk = (id: number) => ({
      id,
      name: `hc-${id}`,
      status: "running",
      created: "2026-12-01T10:00:00+00:00",
      labels: { "hatchery.managed": "true" },
      server_type: { name: "cx22" },
      public_net: { ipv4: { ip: `10.0.0.${id}` }, ipv6: null },
    });
    return page === "1"
      ? { status: 200, body: { servers: [mk(1)], meta: { pagination: { next_page: 2 } } } }
      : { status: 200, body: { servers: [mk(2)], meta: { pagination: { next_page: null } } } };
  };
  const ms = await provider().list({ "hatchery.managed": "true", "hatchery.host": "levin-dev" });
  assert.equal(seen.length, 2);
  assert.equal(ms.length, 2);
  assert.deepEqual(ms[1], {
    id: "2",
    name: "hc-2",
    ip: "10.0.0.2",
    status: "running",
    type: "cx22",
    createdAt: new Date("2026-12-01T10:00:00Z"),
    labels: { "hatchery.managed": "true" },
  });
});

test("retries 429 and 5xx, then succeeds", async () => {
  let n = 0;
  handler = () => {
    n++;
    if (n === 1) return { status: 429, body: { error: { code: "rate_limit_exceeded", message: "slow" } } };
    if (n === 2) return { status: 503, body: {} };
    return { status: 200, body: { servers: [], meta: { pagination: { next_page: null } } } };
  };
  assert.deepEqual(await provider().list({}), []);
  assert.equal(n, 3);
});

test("gives up after 3 retries", async () => {
  handler = () => ({ status: 500, body: { error: { code: "server_error", message: "boom" } } });
  await assert.rejects(provider().destroy("1"), /HTTP 500 \(server_error: boom\)/);
  assert.equal(seen.length, 4);
});

test("error message has method, path, status, code, message and no token", async () => {
  handler = () => ({
    status: 422,
    body: { error: { code: "invalid_input", message: `bad server_type (token ${TOKEN})` } },
  });
  await assert.rejects(
    provider().create({ name: "n", type: "x", image: "i", userData: "", labels: {} }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /^Hetzner POST \/servers -> HTTP 422 \(invalid_input: bad server_type/);
      assert.ok(!err.message.includes(TOKEN));
      return true;
    },
  );
});

test("wrong token yields 401 without leaking it", async () => {
  await assert.rejects(provider("wrong-token-xyz").offers(), (err: unknown) => {
    assert.ok(err instanceof Error);
    assert.match(err.message, /GET \/server_types -> HTTP 401 \(unauthorized/);
    assert.ok(!err.message.includes("wrong-token-xyz"));
    return true;
  });
});

const VALID = /^([A-Za-z0-9]([A-Za-z0-9._-]{0,61}[A-Za-z0-9])?)?$/;

test("labelValue: keeps valid values unchanged", () => {
  assert.equal(labelValue("hatchery-levino-hatchery"), "hatchery-levino-hatchery");
  assert.equal(labelValue("1765000000"), "1765000000");
  assert.equal(labelValue("a.b_c-d"), "a.b_c-d");
  assert.equal(labelValue(""), "");
});

test("labelValue: replaces invalid characters and trims non-alnum edges", () => {
  assert.equal(labelValue("hatchery-foo/bar baz"), "hatchery-foo-bar-baz");
  assert.equal(labelValue("--x--"), "x");
  assert.equal(labelValue("_.äö."), "");
  assert.equal(labelValue("Agent Ü1!"), "Agent--1");
  for (const v of ["--x--", "Agent Ü1!", ".a.", "a/"]) assert.match(labelValue(v), VALID);
});

test("labelValue: long values get a prefix + stable hash, distinct inputs stay distinct", () => {
  const base = "hatchery-forgejo-familie-levinkeller-de-some-org-a-really-long-repository-name";
  const a = labelValue(base + "-one");
  const b = labelValue(base + "-two");
  assert.ok(a.length <= 63 && b.length <= 63);
  assert.match(a, VALID);
  assert.match(b, VALID);
  assert.notEqual(a, b);
  assert.equal(a, labelValue(base + "-one"));
  assert.ok(a.startsWith("hatchery-forgejo-familie"));
  // Exactly 63 stays, 64 is shortened.
  assert.equal(labelValue("a".repeat(63)), "a".repeat(63));
  assert.equal(labelValue("a".repeat(64)).length, 63);
  // Prefix ending in a separator is trimmed so the value stays valid.
  assert.match(labelValue("a".repeat(53) + "-" + "b".repeat(20)), VALID);
});

test("labelSelector", () => {
  assert.equal(labelSelector({}), "");
  assert.equal(labelSelector({ a: "1", "b.c": "x" }), "a==1,b.c==x");
});

test("POST /servers is retried on 429 but never on 5xx (server may already exist)", async () => {
  const spec = { name: "hc-x", type: "cx22", image: "docker-ce", userData: "", labels: {} };
  handler = () => ({ status: 502, body: { error: { code: "server_error", message: "gateway" } } });
  await assert.rejects(provider().create(spec), /HTTP 502/);
  assert.equal(seen.length, 1);

  seen = [];
  let n = 0;
  handler = () => {
    n++;
    if (n === 1) return { status: 429, body: { error: { code: "rate_limit_exceeded", message: "slow" } } };
    return {
      status: 201,
      body: {
        server: {
          id: 7, name: "hc-x", status: "initializing", created: "2026-12-01T10:00:00Z", labels: {},
          server_type: { name: "cx22" }, public_net: { ipv4: { ip: "1.2.3.4" }, ipv6: null },
        },
      },
    };
  };
  assert.deepEqual(await provider().create(spec), { id: "7", ip: "1.2.3.4" });
  assert.equal(seen.length, 2);
});

test("firewall: created with ssh + icmp from the host only, applied by label selector, passed in create", async () => {
  const src = ["95.216.227.226/32", "2a01:4f9:2b:2107::/64"];
  const posted: Record<string, unknown>[] = [];
  handler = (req) => {
    if (req.method === "GET" && req.url.startsWith("/v1/firewalls?")) {
      assert.match(req.url, /name=hatchery-workers/);
      return { status: 200, body: { firewalls: [], meta: { pagination: { page: 1, next_page: null } } } };
    }
    if (req.method === "POST" && req.url === "/v1/firewalls") {
      posted.push(JSON.parse(req.body));
      return { status: 201, body: { firewall: { id: 12300717, name: "hatchery-workers", rules: [], applied_to: [] } } };
    }
    if (req.method === "POST" && req.url === "/v1/servers") {
      assert.deepEqual(JSON.parse(req.body).firewalls, [{ firewall: 12300717 }]);
      return { status: 201, body: { server: { id: 7, public_net: { ipv4: { ip: "1.2.3.4" }, ipv6: null } } } };
    }
    return { status: 404, body: { error: { code: "not_found", message: req.url } } };
  };
  const p = new HetznerProvider({ token: TOKEN, location: "nbg1", baseUrl, retryDelayMs: 1, firewall: { name: "hatchery-workers", sourceIps: src } });
  assert.match(await p.prepare(), /firewall hatchery-workers \(id 12300717\) created: inbound ssh \+ icmp from 95\.216\.227\.226\/32, 2a01:4f9:2b:2107::\/64 only/);
  assert.deepEqual(posted[0], {
    name: "hatchery-workers",
    rules: firewallRules(src),
    apply_to: [{ type: "label_selector", label_selector: { selector: "hatchery.managed==true" } }],
  });
  assert.deepEqual(
    (posted[0].rules as { protocol: string; port?: string; source_ips: string[] }[]).map((r) => [r.protocol, r.port ?? "", r.source_ips.join(",")]),
    [["tcp", "22", src.join(",")], ["icmp", "", src.join(",")]],
  );
  assert.equal((await p.create({ name: "n", type: "cx53", image: "i", userData: "", labels: {} })).id, "7");
  // the firewall is looked up once, not per create
  assert.equal(seen.filter((s) => s.url.startsWith("/v1/firewalls")).length, 2);
});

test("firewall: an existing one (the live one) is kept when it matches, fixed when it does not", async () => {
  const src = ["95.216.227.226/32", "2a01:4f9:2b:2107::/64"];
  let fw = {
    id: 12300717,
    name: "hatchery-workers",
    rules: firewallRules(src).map((r) => ({ ...r, source_ips: [...r.source_ips].reverse(), port: r.port ?? null })),
    applied_to: [{ type: "label_selector", label_selector: { selector: "hatchery.managed=true" } }],
  };
  const actions: string[] = [];
  handler = (req) => {
    if (req.method === "GET") return { status: 200, body: { firewalls: [fw], meta: { pagination: { page: 1, next_page: null } } } };
    actions.push(`${req.url} ${req.body}`);
    return { status: 201, body: { actions: [] } };
  };
  const mk = (ips: string[]) => new HetznerProvider({ token: TOKEN, location: "nbg1", baseUrl, retryDelayMs: 1, firewall: { name: "hatchery-workers", sourceIps: ips } });
  assert.match(await mk(src).prepare(), /\(id 12300717\) up to date: inbound ssh \+ icmp from .* only, applied/);
  // detected sources are used (and said to be detected)
  const det = new HetznerProvider({ token: TOKEN, location: "nbg1", baseUrl, retryDelayMs: 1, firewall: { name: "hatchery-workers", detectSourceIps: async () => src } });
  assert.match(await det.prepare(), /up to date: .* \(detected; set compute\.firewall\.sourceIps to pin them\)/);
  assert.deepEqual(actions, []);
  // another host address and no selector: rules replaced, selector applied
  fw = { ...fw, applied_to: [] };
  assert.match(await mk(["198.51.100.7/32"]).prepare(), /rules updated, applied to the label selector/);
  assert.equal(actions.length, 2);
  assert.match(actions[0], /^\/v1\/firewalls\/12300717\/actions\/set_rules .*198\.51\.100\.7\/32/);
  assert.match(actions[1], /^\/v1\/firewalls\/12300717\/actions\/apply_to_resources .*hatchery\.managed==true/);
});

test("firewall: create refuses when the firewall cannot be set up (no unprotected machine)", async () => {
  handler = (req) => {
    if (req.url.startsWith("/v1/firewalls")) return { status: 403, body: { error: { code: "forbidden", message: "token is read-only" } } };
    throw new Error(`unexpected ${req.method} ${req.url}`);
  };
  const p = new HetznerProvider({ token: TOKEN, location: "nbg1", baseUrl, retryDelayMs: 1, firewall: { name: "hatchery-workers", sourceIps: ["198.51.100.7/32"] } });
  await assert.rejects(p.create({ name: "n", type: "cx53", image: "i", userData: "", labels: {} }), /cannot set up the worker firewall hatchery-workers, no machine created/);
  assert.ok(!seen.some((s) => s.url === "/v1/servers"));
  const none = new HetznerProvider({ token: TOKEN, location: "nbg1", baseUrl, retryDelayMs: 1, firewall: { name: "hatchery-workers", detectSourceIps: async () => [] } });
  await assert.rejects(none.prepare(), /no source addresses found for the hatchery host \(set compute\.firewall\.sourceIps\)/);
});
