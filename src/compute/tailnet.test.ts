import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { HeadscaleClient, aclSnippet, envTag, loadTailnetConfig, machineTag, machineTailnet, projectOf, type MachineTailnet } from "./tailnet.ts";
import { makeKit } from "./testkit.ts";
import { RequestError } from "./types.ts";

const API_KEY = "HEADSCALE-API-KEY-abcdef123456";

/** Fake Headscale v0.29 REST API (shapes taken from a real v0.29.3). */
async function fakeHeadscale() {
  const calls: { method: string; path: string; auth: string; body: any }[] = [];
  const nodes = [
    { id: "7", name: "hc-demo-aaaa", givenName: "hc-demo-aaaa" },
    { id: "8", name: "other", givenName: "other" },
  ];
  const server = createServer((req: IncomingMessage, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : undefined;
      calls.push({ method: req.method!, path: req.url!, auth: String(req.headers.authorization), body });
      const json = (status: number, v: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(v));
      };
      if (req.headers.authorization !== `Bearer ${API_KEY}`) return json(401, { code: 16, message: "Unauthorized" });
      if (req.method === "GET" && req.url === "/api/v1/user?name=hatchery") return json(200, { users: [{ id: "1", name: "hatchery" }] });
      if (req.method === "GET" && req.url?.startsWith("/api/v1/user?name=")) return json(200, { users: [] });
      if (req.method === "POST" && req.url === "/api/v1/preauthkey") {
        if (body.user !== undefined && !/^\d+$/.test(String(body.user))) {
          return json(400, { code: 3, message: `proto: invalid value for uint64 field user: "${body.user}"` });
        }
        return json(200, { preAuthKey: { id: "1", key: "hskey-auth-FAKE_key-0123456789", aclTags: body.aclTags } });
      }
      if (req.method === "GET" && req.url === "/api/v1/node") return json(200, { nodes });
      if (req.method === "DELETE" && req.url?.startsWith("/api/v1/node/")) return json(200, {});
      json(404, { code: 5, message: "Not Found" });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, calls, close: () => new Promise<void>((r) => server.close(() => r())) };
}

test("config: defaults, disabled without API key, validation", () => {
  assert.equal(loadTailnetConfig(undefined, {}), null);
  const c = loadTailnetConfig({ enabled: true, headscaleUrl: "https://hs.example.org/", user: "hatchery", admins: ["levin@"] }, { HATCHERY_HEADSCALE_API_KEY: API_KEY })!;
  assert.equal(c.enabled, true);
  // off unless enabled: true (machines are reached through `forward` by default)
  assert.equal(loadTailnetConfig({ headscaleUrl: "https://hs" }, { HATCHERY_HEADSCALE_API_KEY: API_KEY })!.enabled, false);
  assert.equal(c.headscaleUrl, "https://hs.example.org");
  assert.equal(c.tagPrefix, "tag:hc-");
  assert.equal(c.envTagPrefix, "tag:hatchery-env-");
  assert.equal(c.keyExpiryMinutes, 60);
  assert.equal(loadTailnetConfig({ headscaleUrl: "https://hs" }, {})!.enabled, false);
  assert.equal(loadTailnetConfig({ headscaleUrl: "https://hs", enabled: false }, { HATCHERY_HEADSCALE_API_KEY: API_KEY })!.enabled, false);
  assert.throws(() => loadTailnetConfig({}, {}), /headscaleUrl/);
  assert.throws(() => loadTailnetConfig({ headscaleUrl: "https://hs", tagPrefix: "hc-" }, {}), /tagPrefix/);
  assert.throws(() => loadTailnetConfig({ headscaleUrl: "https://hs", tagPrefix: "tag:x-", envTagPrefix: "tag:x-" }, {}), /differ/);
  assert.throws(() => loadTailnetConfig({ headscaleUrl: "https://hs", keyExpiryMinutes: 1 }, {}), /keyExpiryMinutes/);
  assert.throws(() => loadTailnetConfig({ headscaleUrl: "https://hs", admins: "levin@" }, {}), /admins/);
});

test("names: one tag per project, envs and drones", () => {
  assert.equal(projectOf("hatchery-env-contro"), "contro");
  assert.equal(projectOf("hatchery-controrg-contro-code"), "controrg-contro-code");
  assert.equal(projectOf("hatchery-forgejo.example.de-o-r"), "forgejo-example-de-o-r");
  const cfg = { tagPrefix: "tag:hc-", envTagPrefix: "tag:hatchery-env-" };
  assert.equal(machineTag(cfg, "hatchery-env-contro"), "tag:hc-contro");
  assert.equal(envTag(cfg, "contro"), "tag:hatchery-env-contro");
});

test("client: resolves the user id, mints an ephemeral single-use tagged key with expiry", async () => {
  const hs = await fakeHeadscale();
  try {
    const now = new Date("2026-12-08T10:00:00Z");
    const c = new HeadscaleClient({ headscaleUrl: hs.url, apiKey: API_KEY, user: "hatchery", keyExpiryMinutes: 60 }, { now: () => now });
    const key = await c.createPreAuthKey({ tags: ["tag:hc-demo"], ephemeral: true });
    assert.equal(key, "hskey-auth-FAKE_key-0123456789");
    const post = hs.calls.find((x) => x.method === "POST")!;
    assert.deepEqual(post.body, { user: "1", reusable: false, ephemeral: true, expiration: "2026-12-08T11:00:00.000Z", aclTags: ["tag:hc-demo"] });
    await c.createPreAuthKey({ tags: ["tag:hc-demo"], ephemeral: true });
    assert.equal(hs.calls.filter((x) => x.method === "GET").length, 1, "user id is cached");

    // tags-only key (no user configured)
    const t = new HeadscaleClient({ headscaleUrl: hs.url, apiKey: API_KEY, user: "", keyExpiryMinutes: 30 });
    await t.createPreAuthKey({ tags: ["tag:hc-x"], ephemeral: false });
    assert.equal(hs.calls.at(-1)!.body.user, undefined);
    assert.equal(hs.calls.at(-1)!.body.ephemeral, false);

    // unknown user, wrong key: clear errors without the API key in them
    await assert.rejects(new HeadscaleClient({ headscaleUrl: hs.url, apiKey: API_KEY, user: "nobody", keyExpiryMinutes: 60 }).createPreAuthKey({ tags: [], ephemeral: true }), /user "nobody" not found/);
    await assert.rejects(
      new HeadscaleClient({ headscaleUrl: hs.url, apiKey: "WRONG-KEY-123", user: "", keyExpiryMinutes: 60 }).createPreAuthKey({ tags: [], ephemeral: true }),
      (e: Error) => /401/.test(e.message) && !e.message.includes("WRONG-KEY-123"),
    );

    assert.equal(await c.deleteNodesNamed("hc-demo-aaaa"), 1);
    assert.ok(hs.calls.some((x) => x.method === "DELETE" && x.path === "/api/v1/node/7"));
    assert.ok(!hs.calls.some((x) => x.method === "DELETE" && x.path === "/api/v1/node/8"));
    assert.equal(await c.deleteNodesNamed("gone"), 0);
  } finally {
    await hs.close();
  }
});

test("machineTailnet: tag of the drone's project, hostname = machine name", async () => {
  const hs = await fakeHeadscale();
  try {
    const cfg = loadTailnetConfig({ headscaleUrl: hs.url, user: "hatchery" }, { HATCHERY_HEADSCALE_API_KEY: API_KEY })!;
    const t = machineTailnet(cfg);
    const k = await t.mintMachineKey("hatchery-env-contro", "hc-envcon-abc");
    assert.deepEqual(k, { authKey: "hskey-auth-FAKE_key-0123456789", tag: "tag:hc-contro", hostname: "hc-envcon-abc" });
    assert.equal(t.loginServer, hs.url);
  } finally {
    await hs.close();
  }
});

test("acl: tagOwners per project, admins reach all, each env only its own machines", () => {
  const out = aclSnippet({ tagPrefix: "tag:hc-", envTagPrefix: "tag:hatchery-env-", admins: ["levin@"] }, ["contro", "hatchery", "contro"]);
  assert.match(out, /"tag:hc-contro": \["levin@"\]/);
  assert.match(out, /"tag:hatchery-env-hatchery": \["levin@"\]/);
  assert.match(out, /"src": \["levin@"\], "dst": \["tag:hc-contro:\*","tag:hatchery-env-contro:\*","tag:hc-hatchery:\*","tag:hatchery-env-hatchery:\*"\]/);
  assert.match(out, /"src": \["tag:hatchery-env-contro"\], "dst": \["tag:hc-contro:\*"\]/);
  assert.ok(!/"src": \["tag:hatchery-env-contro"\], "dst": \[[^\]]*hc-hatchery/.test(out), "no cross-project rule");
  // HuJSON: strip comments and trailing commas → valid JSON
  const json = out.replace(/^\s*\/\/.*$/gm, "").replace(/,(\s*[}\]])/g, "$1");
  const parsed = JSON.parse(json);
  assert.equal(parsed.acls.length, 3);
  assert.match(aclSnippet({ tagPrefix: "tag:hc-", envTagPrefix: "tag:hatchery-env-", admins: [] }, ["x"]), /<your-user>@/);
});

function fakeTailnet(opts: { fail?: boolean } = {}) {
  const minted: { drone: string; name: string }[] = [];
  const removed: string[] = [];
  const t: MachineTailnet = {
    loginServer: "https://hs.example.org",
    domain: "levinkeller.local",
    async mintMachineKey(drone, name) {
      if (opts.fail) throw new Error("headscale POST /api/v1/preauthkey returned 400: bad tag");
      minted.push({ drone, name });
      return { authKey: "hskey-auth-SECRET_0123456789", tag: machineTag({ tagPrefix: "tag:hc-" }, drone), hostname: name };
    },
    async removeMachine(name) {
      removed.push(name);
    },
  };
  return { t, minted, removed };
}

test("service: machine joins with a minted key, tailnet host in view/list, node removed on destroy", async () => {
  const f = fakeTailnet();
  const k = makeKit({ deps: { tailnet: f.t } });
  try {
    const { machine } = await k.svc.create("hatchery-org-alpha", "run-1", { type: "cx43", reason: "tests" });
    assert.deepEqual(f.minted, [{ drone: "hatchery-org-alpha", name: machine.name }]);
    assert.equal(machine.tailnetHost, `${machine.name}.levinkeller.local`);
    const userData = k.provider.created[0].userData;
    assert.match(userData, /tailscale up --login-server='https:\/\/hs.example.org'/);
    assert.ok(userData.includes("hskey-auth-SECRET_0123456789"), "key travels in user-data (0600 file)");
    assert.ok(!k.logs.join("\n").includes("hskey-auth-SECRET"), "key never logged");
    const rec = k.ledger.live()[0];
    assert.equal(rec.tailnetHost, machine.name);
    assert.equal(rec.tailnetTag, "tag:hc-org-alpha");
    const rows = await k.svc.listAll();
    assert.equal(rows[0].tailnetHost, `${machine.name}.levinkeller.local`);
    await k.svc.destroy("hatchery-org-alpha", machine.name);
    assert.deepEqual(f.removed, [machine.name]);
  } finally {
    k.cleanup();
  }
});

test("service: headscale refusal fails create with 502 and a hint, nothing created", async () => {
  const f = fakeTailnet({ fail: true });
  const k = makeKit({ deps: { tailnet: f.t } });
  try {
    await assert.rejects(k.svc.create("hatchery-org-alpha", "run-1", { type: "cx43", reason: "tests" }), (e: unknown) => {
      assert.ok(e instanceof RequestError);
      assert.equal(e.status, 502);
      assert.match(e.message, /tagOwners/);
      return true;
    });
    assert.equal(k.provider.created.length, 0);
    assert.equal(k.ledger.live().length, 0);
    // the reservation was freed: a later create works
    const ok = makeKit({ deps: { tailnet: fakeTailnet().t } });
    await ok.svc.create("hatchery-org-alpha", "run-1", { type: "cx43", reason: "tests" });
    ok.cleanup();
  } finally {
    k.cleanup();
  }
});

test("service: envs get a readable machine name", async () => {
  const k = makeKit();
  try {
    k.running.push("hatchery-env-contro");
    const { machine } = await k.svc.create("hatchery-env-contro", "run-9", { type: "cx43", reason: "tests" });
    assert.match(machine.name, /^hc-contro-/);
  } finally {
    k.cleanup();
  }
});
