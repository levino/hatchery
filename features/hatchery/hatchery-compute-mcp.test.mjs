// Tests for hatchery-compute-mcp.mjs: spawn the shim against a fake compute.sock.
// Run: docker run --rm -v "$PWD":/app -w /app node:24-slim node --test features/hatchery/hatchery-compute-mcp.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const SHIM = path.join(path.dirname(new URL(import.meta.url).pathname), "hatchery-compute-mcp.mjs");
const KEY = "-----BEGIN OPENSSH PRIVATE KEY-----\nfake\n-----END OPENSSH PRIVATE KEY-----";

let tmp, sock, server;
const requests = [];
const machines = new Map();

function machine(name, ip) {
  return { name, type: "cx22", cores: 2, ramGb: 4, ip, sshUser: "root", privateKey: KEY, sshCommand: `ssh root@${ip}`, dockerHost: `ssh://root@${ip}`, costEur: 0 };
}

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hc-mcp-"));
  sock = path.join(tmp, "compute.sock");
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : undefined;
      requests.push({ method: req.method, url: req.url, run: req.headers["x-hatchery-run"], body });
      const json = (status, obj) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      if (req.method === "POST" && req.url === "/heartbeat") return json(200, { ok: true });
      if (req.method === "GET" && req.url === "/host_status") return json(200, { load1: 3.5, cores: 8 });
      if (req.method === "POST" && req.url === "/machines") {
        if (body.type === "huge") return json(403, { error: "maxCores 16 exceeded" });
        const m = machine(`hc-test-${machines.size + 1}`, `10.0.0.${machines.size + 1}`);
        machines.set(m.name, m);
        return json(200, { machine: m });
      }
      if (req.method === "GET" && req.url === "/machines") return json(200, { machines: [...machines.values()] });
      const ex = req.url.match(/^\/machines\/([^/]+)\/exec$/);
      if (req.method === "POST" && ex) return json(200, { exitCode: 0, stdout: "ok\n", stderr: "" });
      const rs = req.url.match(/^\/machines\/([^/]+)\/resize$/);
      if (req.method === "POST" && rs) {
        const m = machine(`hc-test-${machines.size + 1}`, `10.0.0.${machines.size + 1}`);
        machines.set(m.name, m);
        return json(200, { machine: m, retiring: [decodeURIComponent(rs[1])], note: "push your branches" });
      }
      const del = req.url.match(/^\/machines\/([^/]+)$/);
      if (req.method === "DELETE" && del) {
        if (!machines.delete(decodeURIComponent(del[1]))) return json(404, { error: "unknown machine" });
        return json(200, { ok: true, costEur: 0.02 });
      }
      json(404, { error: "not found" });
    });
  });
  await new Promise((r) => server.listen(sock, r));
});

after(() => {
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** Start the shim; returns { call(method, params), notify, close }. */
function startShim(env = {}) {
  const home = fs.mkdtempSync(path.join(tmp, "home-"));
  const child = spawn(process.execPath, [SHIM], {
    env: { ...process.env, HOME: home, HATCHERY_COMPUTE_SOCKET: sock, ...env },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const waiting = new Map();
  readline.createInterface({ input: child.stdout }).on("line", (line) => {
    const msg = JSON.parse(line);
    waiting.get(msg.id)?.(msg);
    waiting.delete(msg.id);
  });
  let next = 1;
  return {
    home,
    call(method, params) {
      const id = next++;
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      return new Promise((resolve) => waiting.set(id, resolve));
    },
    notify(method) {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method }) + "\n");
    },
    async tool(name, args = {}) {
      const r = await this.call("tools/call", { name, arguments: args });
      return { ...r.result, data: r.result.isError ? r.result.content[0].text : JSON.parse(r.result.content[0].text) };
    },
    close() {
      child.stdin.end();
      return new Promise((r) => child.on("exit", r));
    },
  };
}

test("--version", async () => {
  const out = await new Promise((resolve) => {
    const c = spawn(process.execPath, [SHIM, "--version"]);
    let s = "";
    c.stdout.on("data", (d) => (s += d));
    c.on("exit", () => resolve(s));
  });
  assert.match(out, /^hatchery-compute-mcp \d+\.\d+\.\d+/);
});

test("initialize, tools/list, ping, unknown method, tools/call + run header", async () => {
  const s = startShim();
  const init = await s.call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } });
  assert.equal(init.result.protocolVersion, "2025-06-18");
  assert.equal(init.result.serverInfo.name, "hatchery-compute");
  assert.deepEqual(init.result.capabilities, { tools: {} });
  s.notify("notifications/initialized");

  const list = await s.call("tools/list", {});
  assert.deepEqual(
    list.result.tools.map((t) => t.name),
    ["host_status", "offers", "create", "list", "exec", "destroy", "resize"],
  );
  for (const t of list.result.tools) assert.equal(t.inputSchema.type, "object");
  const tool = (n) => list.result.tools.find((t) => t.name === n);
  assert.deepEqual(tool("create").inputSchema.required, ["reason"]);
  assert.deepEqual(Object.keys(tool("create").inputSchema.properties).sort(), ["agent", "force_new", "max_hours", "reason", "type"]);
  assert.deepEqual(Object.keys(tool("exec").inputSchema.properties).sort(), ["command", "machine", "timeout_sec", "workdir"]);
  // the model is told the shared-machine rules where it decides
  assert.match(tool("create").description, /reused: true/);
  assert.match(tool("create").description, /\/work\/<agent>/);
  assert.match(tool("destroy").description, /Normally do NOT call this/);
  assert.match(tool("resize").description, /cx43 -> cx53 -> ccx33\/ccx43/);

  assert.deepEqual((await s.call("ping")).result, {});
  const unk = await s.call("does/not/exist");
  assert.equal(unk.error.code, -32601);

  const before = requests.length;
  const st = await s.tool("host_status");
  assert.ok(!st.isError);
  assert.equal(st.data.load1, 3.5);
  const mine = requests.slice(before).filter((r) => r.url === "/host_status");
  assert.equal(mine.length, 1);
  assert.match(mine[0].run, /^[0-9a-f-]{36}$/);
  // heartbeat on initialize, same run id
  const hb = () => requests.filter((r) => r.url === "/heartbeat" && r.run === mine[0].run);
  for (let i = 0; i < 50 && hb().length === 0; i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(hb().length >= 1, "heartbeat sent with the run id");

  const missing = await s.tool("create", { type: "cx22", reason: "" });
  assert.ok(missing.isError);
  assert.match(missing.data, /reason/);
  await s.close();
});

test("create writes key + ssh config and strips privateKey; destroy cleans up", async () => {
  const s = startShim();
  await s.call("initialize", { protocolVersion: "2025-06-18", capabilities: {} });
  const r = await s.tool("create", { type: "cx22", reason: "run tests", agent: "lead" });
  assert.ok(!r.isError, r.data);
  const m = r.data.machine;
  assert.equal(m.privateKey, undefined);
  assert.ok(!JSON.stringify(r.data).includes("PRIVATE KEY"));
  assert.equal(m.sshAlias, m.name); // names start with hc- already
  assert.equal(m.sshCommand, `ssh ${m.name}`);
  assert.equal(m.dockerHost, `ssh://${m.name}`);
  assert.deepEqual(requests.at(-1).body, { type: "cx22", reason: "run tests", agent: "lead" });

  const dir = path.join(s.home, ".ssh", "hatchery-compute");
  const keyFile = path.join(dir, m.name);
  assert.equal(fs.readFileSync(keyFile, "utf8"), KEY + "\n");
  assert.equal(fs.statSync(keyFile).mode & 0o777, 0o600);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  const cfg = fs.readFileSync(path.join(dir, "config"), "utf8");
  assert.match(cfg, new RegExp(`Host ${m.name}\\n  HostName ${m.ip.replace(/\./g, "\\.")}\\n  User root\\n  IdentityFile ${keyFile}`));
  assert.match(cfg, /IdentitiesOnly yes/);
  assert.match(cfg, /StrictHostKeyChecking no/);
  assert.match(cfg, /UserKnownHostsFile \/dev\/null/);
  const main = fs.readFileSync(path.join(s.home, ".ssh", "config"), "utf8");
  assert.equal(main.split("\n")[0], "Include ~/.ssh/hatchery-compute/config");

  // list refreshes (no duplicate blocks)
  const l = await s.tool("list");
  assert.ok(l.data.machines.every((x) => x.privateKey === undefined));
  const cfg2 = fs.readFileSync(path.join(dir, "config"), "utf8");
  assert.equal(cfg2.split(`Host ${m.name}\n`).length, 2);

  const d = await s.tool("destroy", { machine: m.name });
  assert.ok(!d.isError);
  assert.equal(d.data.costEur, 0.02);
  assert.ok(!fs.existsSync(keyFile));
  assert.ok(!fs.readFileSync(path.join(dir, "config"), "utf8").includes(m.name));
  await s.close();
});

test("create forwards force_new/type, exec forwards workdir, resize keeps the old alias (it retires)", async () => {
  const s = startShim();
  const r = await s.tool("create", { reason: "build", agent: "lead", force_new: true });
  assert.ok(!r.isError, r.data);
  assert.deepEqual(requests.at(-1).body, { reason: "build", agent: "lead", force_new: true });
  assert.match(r.data.machine.howToUse, /\/work\/<agent>/);
  assert.match(r.data.machine.howToUse, /hatchery-workdir/);
  const name = r.data.machine.name;
  const e = await s.tool("exec", { machine: name, command: "pnpm test", workdir: "lead" });
  assert.ok(!e.isError, e.data);
  assert.deepEqual(requests.at(-1).body, { command: "pnpm test", workdir: "lead" });
  const rz = await s.tool("resize", { machine: name, type: "cx53" });
  assert.ok(!rz.isError, rz.data);
  assert.deepEqual(rz.data.retiring, [name]);
  const cfg = fs.readFileSync(path.join(s.home, ".ssh", "hatchery-compute", "config"), "utf8");
  assert.ok(cfg.includes(`Host ${name}\n`), "old machine stays reachable while it retires");
  assert.ok(cfg.includes(`Host ${rz.data.machine.name}\n`));
  await s.close();
});

test("existing ~/.ssh/config keeps its content, Include goes to the top", async () => {
  const s = startShim();
  fs.mkdirSync(path.join(s.home, ".ssh"));
  fs.writeFileSync(path.join(s.home, ".ssh", "config"), "Host foo\n  User bar\n");
  const r = await s.tool("create", { type: "cx22", reason: "x" });
  const main = fs.readFileSync(path.join(s.home, ".ssh", "config"), "utf8");
  assert.ok(main.startsWith("Include ~/.ssh/hatchery-compute/config\n"));
  assert.match(main, /Host foo\n  User bar/);
  await s.tool("create", { type: "cx22", reason: "y" });
  const again = fs.readFileSync(path.join(s.home, ".ssh", "config"), "utf8");
  assert.equal(again.split("Include ~/.ssh/hatchery-compute/config").length, 2);
  await s.tool("destroy", { machine: r.data.machine.name });
  await s.close();
});

test("403 from the service is an isError result telling the agent to ask", async () => {
  const s = startShim();
  const r = await s.tool("create", { type: "huge", reason: "big" });
  assert.equal(r.isError, true);
  assert.match(r.data, /HTTP 403/);
  assert.match(r.data, /maxCores 16 exceeded/);
  assert.match(r.data, /Ask your lead or the user before retrying/);
  const d = await s.tool("destroy", { machine: "hc-nope" });
  assert.equal(d.isError, true);
  assert.match(d.data, /HTTP 404.*unknown machine/);
  await s.close();
});

test("missing socket: every tool explains compute is not enabled", async () => {
  const s = startShim({ HATCHERY_COMPUTE_SOCKET: path.join(tmp, "nope.sock") });
  const init = await s.call("initialize", { protocolVersion: "2025-06-18", capabilities: {} });
  assert.equal(init.result.serverInfo.name, "hatchery-compute");
  for (const name of ["host_status", "offers", "list", "create", "destroy"]) {
    const r = await s.tool(name, { type: "cx22", reason: "x", machine: "m" });
    assert.equal(r.isError, true, name);
    assert.match(r.data, /not enabled for this drone/);
  }
  await s.close();
});
