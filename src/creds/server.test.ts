import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SocketManager, FORWARD_SOCKET } from "./server.ts";
import { ForwardSessions } from "./sessions.ts";
import { TokenProvider } from "./token.ts";
import type { Config } from "../config.ts";

/** Fake GitHub: installation tokens + DELETE /installation/token. */
async function fakeGitHub() {
  let seq = 0;
  const live = new Set<string>();
  const minted: { token: string; repos: string[]; installation: string }[] = [];
  const revoked: string[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const m = req.url?.match(/^\/app\/installations\/(\d+)\/access_tokens$/);
      if (req.method === "POST" && m) {
        if (!String(req.headers.authorization).startsWith("Bearer ey")) {
          res.writeHead(401);
          return res.end("{}");
        }
        const token = `ghs_fake${++seq}`;
        live.add(token);
        minted.push({ token, repos: JSON.parse(raw).repositories, installation: m[1] });
        res.writeHead(201, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ token, expires_at: new Date(Date.now() + 3600_000).toISOString() }));
      }
      if (req.method === "DELETE" && req.url === "/installation/token") {
        const t = String(req.headers.authorization).replace(/^Bearer /, "");
        if (!live.delete(t)) {
          res.writeHead(401);
          return res.end("{}");
        }
        revoked.push(t);
        res.writeHead(204);
        return res.end();
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    minted,
    revoked,
    live,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

function testConfig(): Config {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return {
    githubClientId: "Iv1.test",
    githubAppPrivateKey: privateKey.export({ type: "pkcs1", format: "pem" }).toString(),
    githubUser: "",
    installations: { allowed: "111", other: "222" },
    headscaleAuthKey: "x",
    tailscaleDomain: "x",
    socketDir: "",
    dotfilesRepo: "",
    forgejo: {},
  };
}

function call(socketPath: string, method: string, path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, method, path }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

async function setup() {
  const gh = await fakeGitHub();
  process.env.HATCHERY_GITHUB_API_URL = gh.url;
  const dir = mkdtempSync(join(tmpdir(), "creds-"));
  const logs: string[] = [];
  const sm = new SocketManager(dir, new TokenProvider(testConfig()), { log: (l) => logs.push(l) });
  const drone = "hatchery-env-demo";
  sm.createSocket(drone, ["allowed/repo", "allowed/two"]);
  await new Promise((r) => setTimeout(r, 50));
  const local = join(dir, drone, "creds.sock");
  const fwd = join(dir, drone, FORWARD_SOCKET);
  return {
    gh,
    sm,
    logs,
    drone,
    local,
    fwd,
    async done() {
      sm.shutdown();
      await gh.close();
      rmSync(dir, { recursive: true, force: true });
      delete process.env.HATCHERY_GITHUB_API_URL;
    },
  };
}

test("forward socket: session required, scope enforced like creds.sock", async () => {
  const s = await setup();
  try {
    assert.equal((await call(s.fwd, "GET", "/token?repo=allowed/repo")).status, 400);
    assert.equal((await call(s.fwd, "GET", "/token?repo=allowed/repo&session=bad!id")).status, 400);
    const denied = await call(s.fwd, "GET", "/token?repo=other/x&session=s1");
    assert.equal(denied.status, 403);
    assert.match(denied.body, /not connected to other\/x/);
    assert.equal(s.gh.minted.length, 0);
    assert.equal((await call(s.fwd, "POST", "/session/end?session=s1")).status, 404, "a machine cannot end sessions");
  } finally {
    await s.done();
  }
});

test("forward tokens: fresh per session (not the shared cache), reused within it, revoked at session end", async () => {
  const s = await setup();
  try {
    const localTok = (await call(s.local, "GET", "/token?repo=allowed/repo")).body;
    const a1 = (await call(s.fwd, "GET", "/token?repo=allowed/repo&session=sa")).body;
    const a2 = (await call(s.fwd, "GET", "/token?repo=allowed/repo&session=sa")).body;
    const b1 = (await call(s.fwd, "GET", "/token?repo=allowed/repo&session=sb")).body;
    const aOrg = (await call(s.fwd, "GET", "/token?org=allowed&session=sa")).body;
    assert.match(a1, /^ghs_fake\d+$/);
    assert.equal(a1, a2, "reused within the session");
    assert.notEqual(a1, localTok, "never the shared cached token");
    assert.notEqual(a1, b1, "sessions don't share tokens");
    assert.notEqual(aOrg, a1, "other scope, other token");
    assert.deepEqual(s.gh.minted.find((m) => m.token === aOrg)!.repos, ["repo", "two"]);
    assert.equal(s.gh.minted.find((m) => m.token === a1)!.installation, "111");

    const end = await call(s.local, "POST", "/session/end?session=sa");
    assert.equal(end.status, 200);
    assert.equal(end.body, "revoked 2");
    assert.deepEqual(s.gh.revoked.sort(), [a1, aOrg].sort());
    assert.ok(s.gh.live.has(b1), "other session untouched");
    assert.ok(s.gh.live.has(localTok), "env's own token untouched");
    assert.equal((await call(s.local, "POST", "/session/end?session=sa")).body, "revoked 0", "idempotent");

    // a new request with the same session id gets a new token
    const a3 = (await call(s.fwd, "GET", "/token?repo=allowed/repo&session=sa")).body;
    assert.ok(![a1, aOrg].includes(a3));
  } finally {
    await s.done();
  }
});

test("narrowing the scope or removing the socket revokes all session tokens", async () => {
  const s = await setup();
  try {
    const t = (await call(s.fwd, "GET", "/token?repo=allowed/two&session=s1")).body;
    s.sm.updateSocket(s.drone, ["allowed/repo"]);
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(s.gh.revoked, [t]);
    assert.equal((await call(s.fwd, "GET", "/token?repo=allowed/two&session=s1")).status, 403, "scope updated in place");
    const u = (await call(s.fwd, "GET", "/token?repo=allowed/repo&session=s2")).body;
    s.sm.removeSocket(s.drone);
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(s.gh.revoked, [t, u]);
  } finally {
    await s.done();
  }
});

test("sessions: failed revocation is logged, expired sessions are pruned", async () => {
  let t = 0;
  const logs: string[] = [];
  const src = {
    getToken: async () => "x",
    mintToken: async () => ({ token: `tok${++t}`, expiresAt: new Date(now + 3600_000) }),
    revokeToken: async () => {
      throw new Error("boom");
    },
  };
  let now = Date.parse("2026-12-08T10:00:00Z");
  const fs = new ForwardSessions(src, { log: (l) => logs.push(l), now: () => now });
  await fs.token("d", "s", ["o/r"]);
  assert.equal(await fs.end("d", "s"), 0);
  assert.match(logs.join("\n"), /revocation failed .*boom/);
  await fs.token("d", "s2", ["o/r"]);
  now += 3 * 3600_000;
  fs.prune();
  assert.equal(fs.size("d"), 0);
});
