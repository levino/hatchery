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
let created = 0;
/** Names the fake service reports as still booting. */
const booting = new Set();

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
      requests.push({ method: req.method, url: req.url, body });
      const json = (status, obj) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      if (req.method === "GET" && req.url === "/host_status") return json(200, { load1: 3.5, cores: 8 });
      if (req.method === "POST" && req.url === "/machines") {
        if (body.type === "huge") return json(403, { error: "maxCores 16 exceeded" });
        const n = ++created;
        const m = machine(`hc-test-${body.name || n}`, `10.0.0.${n}`);
        machines.set(m.name, m);
        return json(200, { machine: m });
      }
      if (req.method === "GET" && req.url === "/machines") {
        const list = [...machines.values()].map((m) =>
          booting.has(m.name) ? { ...m, ready: false, state: "booting", bootingSec: 42 } : { ...m, ready: true, state: "ready" },
        );
        return json(200, { machines: list, maxMachinesPerDrone: 8 });
      }
      const ex = req.url.match(/^\/machines\/([^/]+)\/exec$/);
      if (req.method === "POST" && ex) return json(200, { exitCode: 0, stdout: "ok\n", stderr: "" });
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
      const t = r.result.content[0].text;
      const json = t.startsWith("NOTICE: ") ? t.slice(t.indexOf("\n\n") + 2) : t;
      return { ...r.result, data: r.result.isError ? t : JSON.parse(json) };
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

test("initialize, tools/list, ping, unknown method, tools/call", async () => {
  const s = startShim();
  const init = await s.call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } });
  assert.equal(init.result.protocolVersion, "2025-06-18");
  assert.equal(init.result.serverInfo.name, "hatchery-compute");
  assert.deepEqual(init.result.capabilities, { tools: {} });
  assert.match(init.result.instructions, /Rent your own servers/);
  s.notify("notifications/initialized");

  const list = await s.call("tools/list", {});
  assert.deepEqual(list.result.tools.map((t) => t.name), ["list", "create", "destroy", "exec", "forward", "offers", "host_status"]);
  for (const t of list.result.tools) assert.equal(t.inputSchema.type, "object");
  const tool = (n) => list.result.tools.find((t) => t.name === n);
  assert.equal(tool("create").inputSchema.required, undefined, "create needs nothing");
  assert.deepEqual(Object.keys(tool("create").inputSchema.properties).sort(), ["max_hours", "name", "purpose", "type"]);
  assert.deepEqual(tool("forward").inputSchema.properties.action.enum, ["start", "list", "stop"]);
  assert.deepEqual(Object.keys(tool("exec").inputSchema.properties).sort(), ["background", "command", "log_name", "machine", "timeout_sec", "workdir"]);
  assert.match(tool("create").description, /Every call is a NEW machine/);
  for (const t of list.result.tools) assert.ok(!/shared work machine|resize|upgradeSuggested|lead/.test(t.description), t.name);

  assert.deepEqual((await s.call("ping")).result, {});
  const unk = await s.call("does/not/exist");
  assert.equal(unk.error.code, -32601);

  const before = requests.length;
  const st = await s.tool("host_status");
  assert.ok(!st.isError);
  assert.equal(st.data.load1, 3.5);
  assert.deepEqual(requests.slice(before).map((r) => r.url), ["/host_status"], "no heartbeats");

  const missing = await s.tool("exec", { machine: "m" });
  assert.ok(missing.isError);
  assert.match(missing.data, /command/);
  await s.close();
});

test("create writes key + ssh config and strips privateKey; destroy cleans up", async () => {
  const s = startShim();
  await s.call("initialize", { protocolVersion: "2025-06-18", capabilities: {} });
  const r = await s.tool("create", { type: "cx22", purpose: "run tests" });
  assert.ok(!r.isError, r.data);
  const m = r.data.machine;
  assert.equal(m.privateKey, undefined);
  assert.ok(!JSON.stringify(r.data).includes("PRIVATE KEY"));
  assert.equal(m.sshAlias, m.name); // names start with hc- already
  assert.equal(m.sshCommand, `ssh ${m.name}`);
  assert.equal(m.dockerHost, `ssh://${m.name}`);
  assert.deepEqual(requests.at(-1).body, { agent: requests.at(-1).body.agent, type: "cx22", purpose: "run tests" });
  assert.match(requests.at(-1).body.agent, /^s-[0-9a-f]{6}$/);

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

test("create forwards type/name/purpose/max_hours; exec forwards workdir and background", async () => {
  const s = startShim({ HATCHERY_AGENT_NAME: "lead" });
  const r = await s.tool("create", { type: "cx53", name: "build", purpose: "cargo build", max_hours: 3 });
  assert.ok(!r.isError, r.data);
  assert.deepEqual(requests.at(-1).body, { agent: "lead", type: "cx53", name: "build", purpose: "cargo build", max_hours: 3 });
  const name = r.data.machine.name;
  assert.equal(name, "hc-test-build");
  assert.equal(r.data.machine.sshAlias, name);
  const e = await s.tool("exec", { machine: name, command: "pnpm test", workdir: "lead" });
  assert.ok(!e.isError, e.data);
  assert.deepEqual(requests.at(-1).body, { command: "pnpm test", workdir: "lead" });
  const bg = await s.tool("exec", { machine: name, command: "pnpm dev", workdir: "lead", background: true, log_name: "dev" });
  assert.ok(!bg.isError, bg.data);
  assert.deepEqual(requests.at(-1).body, { command: "pnpm dev", workdir: "lead", background: true, log_name: "dev" });
  await s.tool("destroy", { machine: name });
  await s.close();
});

test("existing ~/.ssh/config keeps its content, Include goes to the top", async () => {
  const s = startShim();
  fs.mkdirSync(path.join(s.home, ".ssh"));
  fs.writeFileSync(path.join(s.home, ".ssh", "config"), "Host foo\n  User bar\n");
  const r = await s.tool("create", { type: "cx22", purpose: "x" });
  const main = fs.readFileSync(path.join(s.home, ".ssh", "config"), "utf8");
  assert.ok(main.startsWith("Include ~/.ssh/hatchery-compute/config\n"));
  assert.match(main, /Host foo\n  User bar/);
  await s.tool("create", { type: "cx22", purpose: "y" });
  const again = fs.readFileSync(path.join(s.home, ".ssh", "config"), "utf8");
  assert.equal(again.split("Include ~/.ssh/hatchery-compute/config").length, 2);
  await s.tool("destroy", { machine: r.data.machine.name });
  await s.close();
});

test("403 from the service is an isError result with the service's message", async () => {
  const s = startShim();
  const r = await s.tool("create", { type: "huge" });
  assert.equal(r.isError, true);
  assert.match(r.data, /HTTP 403/);
  assert.match(r.data, /maxCores 16 exceeded/);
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
    const r = await s.tool(name, name === "create" ? { type: "cx22" } : name === "destroy" ? { machine: "m" } : {});
    assert.equal(r.isError, true, name);
    assert.match(r.data, /not enabled for this drone/);
  }
  await s.close();
});

// --- session agent names ---------------------------------------------------------

test("agent name: unique per session (s-<6>), HATCHERY_AGENT_NAME wins; sent with create, shown in list", async () => {
  const a = startShim();
  const b = startShim();
  const c = startShim({ HATCHERY_AGENT_NAME: "orchestrator-2" });
  try {
    const ra = await a.tool("create", {});
    const bodyA = requests.at(-1).body;
    await b.tool("create", {});
    const bodyB = requests.at(-1).body;
    assert.match(bodyA.agent, /^s-[0-9a-f]{6}$/);
    assert.match(bodyB.agent, /^s-[0-9a-f]{6}$/);
    assert.notEqual(bodyA.agent, bodyB.agent);
    assert.ok(!ra.isError, ra.data);
    await c.tool("create", {});
    assert.equal(requests.at(-1).body.agent, "orchestrator-2");
    const l = await c.tool("list");
    assert.equal(l.data.yourAgentName, "orchestrator-2");
    assert.equal(l.data.maxMachinesPerDrone, 8);
  } finally {
    await Promise.all([a.close(), b.close(), c.close()]);
  }
  const out = await new Promise((resolve) => {
    const ch = spawn(process.execPath, [SHIM, "--agent-name"], { env: { ...process.env, HATCHERY_AGENT_NAME: "../bad" } });
    let t = "";
    ch.stdout.on("data", (d) => (t += d));
    ch.on("exit", () => resolve(t.trim()));
  });
  assert.match(out, /^s-[0-9a-f]{6}$/, "an invalid HATCHERY_AGENT_NAME falls back");
});

// --- forward (fake ssh binary) -----------------------------------------------------

function fakeSsh() {
  const bin = path.join(tmp, "fake-ssh");
  fs.writeFileSync(
    bin,
    `#!${process.execPath}
const fs = require("fs"), net = require("net");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_SSH_LOG, JSON.stringify({ pid: process.pid, args }) + "\\n");
const [bind, port, , rport] = args[args.indexOf("-L") + 1].split(":");
const body = "fake " + args.at(-1) + ":" + rport;
net.createServer((s) => s.end("HTTP/1.1 200 OK\\r\\nContent-Length: " + body.length + "\\r\\nConnection: close\\r\\n\\r\\n" + body)).listen(Number(port), bind);
process.on("SIGTERM", () => process.exit(0));
`,
    { mode: 0o755 },
  );
  return bin;
}

const get = (port) =>
  new Promise((resolve) => {
    http.get({ host: "127.0.0.1", port, path: "/" }, (res) => {
      let t = "";
      res.on("data", (d) => (t += d));
      res.on("end", () => resolve(t));
    }).on("error", () => resolve(null));
  });

async function until(fn, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
  return fn();
}

function freePort() {
  return new Promise((resolve) => {
    const srv = http.createServer().listen(0, "0.0.0.0", () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

test("forward: start, list with URL, restart after ssh dies, stop; stops by itself when the machine is gone", async () => {
  const log = path.join(tmp, "ssh.log");
  const env = { HATCHERY_COMPUTE_SSH: fakeSsh(), FAKE_SSH_LOG: log, HATCHERY_FORWARD_CHECK_MS: "200", HATCHERY_AGENT_NAME: "orch-f" };
  const s = startShim(env);
  for (const n of [...machines.keys()]) machines.delete(n);
  const portBase = await freePort();
  try {
    const m = (await s.tool("create", {})).data.machine.name;
    let r = await s.tool("forward", { action: "start" });
    assert.match(r.data, /port must be an integer/);
    const st = await s.tool("forward", { action: "start", port: portBase });
    assert.ok(!st.isError, st.data);
    assert.equal(st.data.port, portBase);
    assert.equal(st.data.remotePort, portBase);
    assert.equal(st.data.machine, m, "the only machine is the default");
    assert.equal(st.data.state, "up");
    assert.equal(st.data.url, `http://${os.hostname()}:${portBase}`);
    assert.equal(await get(portBase), `fake ${m}:${portBase}`);
    const first = fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)).at(-1);
    assert.deepEqual(first.args.slice(-3), ["-L", `0.0.0.0:${portBase}:localhost:${portBase}`, m]);
    for (const o of ["ExitOnForwardFailure=yes", "ServerAliveInterval=15"]) assert.ok(first.args.includes(o), o);
    assert.equal(first.args[first.args.indexOf("-F") + 1], path.join(s.home, ".ssh", "hatchery-compute", "config"));

    // refusals: same port again, a port in use, a privileged port
    r = await s.tool("forward", { action: "start", port: portBase });
    assert.match(r.data, /already forwarded/);
    const busy = http.createServer().listen(0, "0.0.0.0");
    await new Promise((res) => busy.once("listening", res));
    try {
      r = await s.tool("forward", { action: "start", port: busy.address().port });
      assert.match(r.data, /already in use in this drone/);
    } finally {
      busy.close();
    }
    r = await s.tool("forward", { action: "start", port: 80 });
    assert.match(r.data, /below 1024/);

    // a second one with explicit remote port
    const p2 = await freePort();
    r = await s.tool("forward", { action: "start", port: p2, remote_port: 3000 });
    assert.ok(!r.isError, r.data);
    assert.equal(await get(p2), `fake ${m}:3000`);

    // ssh dies -> the supervisor restarts it
    const lst = await s.tool("forward", { action: "list" });
    assert.deepEqual(lst.data.forwards.map((f) => [f.port, f.running, f.sshUp]).sort(), [[portBase, true, true], [p2, true, true]].sort());
    const f1 = JSON.parse(fs.readFileSync(path.join(s.home, ".ssh", "hatchery-compute", "forwards.json"), "utf8")).forwards.find((f) => f.port === portBase);
    process.kill(f1.sshPid, "SIGKILL");
    const back = await until(async () => {
      const f = JSON.parse(fs.readFileSync(path.join(s.home, ".ssh", "hatchery-compute", "forwards.json"), "utf8")).forwards.find((x) => x.port === portBase);
      return f && f.restarts === 1 && f.sshPid && f.sshPid !== f1.sshPid && (await get(portBase)) === `fake ${m}:${portBase}` ? f : null;
    });
    assert.ok(back, "restarted");
    assert.match(back.lastError, /ssh exited \(SIGKILL\)/);

    // survives the MCP session
    await s.close();
    assert.equal(await get(portBase), `fake ${m}:${portBase}`);
    const stopped = await callIn(s.home, env, "forward", { action: "stop", port: portBase });
    assert.equal(stopped.stopped, portBase);
    assert.equal(await until(async () => (await get(portBase)) === null), true);
    assert.equal(alive(f1.pid), false);
    const gone = await callIn(s.home, env, "forward", { action: "stop", port: portBase }, true);
    assert.match(gone, /no forward on port/);

    // a second machine: now machine must be named
    const m2 = (await callIn(s.home, env, "create", {})).machine.name;
    const amb = await callIn(s.home, env, "forward", { action: "start", port: await freePort() }, true);
    assert.match(amb, new RegExp(`Several machines \\(${m}, ${m2}\\): pass machine`));

    // the machine is gone (destroyed elsewhere) -> its forwards stop by themselves
    machines.delete(m);
    const ended = await until(async () => (await get(p2)) === null, 5000);
    assert.equal(ended, true);
    const left = await callIn(s.home, env, "forward", { action: "list" });
    assert.deepEqual(left.forwards, []);
    assert.match(fs.readFileSync(path.join(s.home, ".ssh", "hatchery-compute", `forward-${p2}.log`), "utf8"), new RegExp(`stopped: ${m} is gone`));
    machines.delete(m2);
  } finally {
    killForwards(s.home);
  }
});

/** Running (not a zombie: orphans are reparented to a PID 1 that may never reap them). */
function alive(pid) {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").length > 0;
  } catch {
    return true;
  }
}

function killForwards(home) {
  try {
    for (const f of JSON.parse(fs.readFileSync(path.join(home, ".ssh", "hatchery-compute", "forwards.json"), "utf8")).forwards) {
      for (const pid of [f.pid, f.sshPid]) if (pid && alive(pid)) process.kill(pid, "SIGKILL");
    }
  } catch {}
}

/** One tool call in a fresh shim on an existing HOME. */
async function callIn(home, env, name, args, expectError = false) {
  const child = spawn(process.execPath, [SHIM], {
    env: { ...process.env, HOME: home, HATCHERY_COMPUTE_SOCKET: sock, ...env },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const line = await new Promise((resolve) => {
    readline.createInterface({ input: child.stdout }).once("line", resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) + "\n");
  });
  child.stdin.end();
  const r = JSON.parse(line).result;
  assert.equal(!!r.isError, expectError, r.content[0].text);
  return expectError ? r.content[0].text : JSON.parse(r.content[0].text);
}

test("a booting machine is shown as such in list (no ssh setup yet)", async () => {
  const s = startShim();
  try {
    const m = machine("hc-test-boot", "10.0.9.1");
    machines.set(m.name, m);
    booting.add(m.name);
    const l = await s.tool("list", {});
    assert.ok(!l.isError, l.data);
    const bm = l.data.machines.find((x) => x.name === "hc-test-boot");
    assert.equal(bm.state, "booting");
    assert.match(bm.notice, /^booting for 42 s/);
    assert.equal(bm.privateKey, undefined);
    assert.equal(bm.sshAlias, undefined);
  } finally {
    booting.clear();
    machines.delete("hc-test-boot");
    await s.close();
  }
});

test("forward: url with the tailnet name and urlIp with the tailnet IPv4 (for the iOS simulator)", async () => {
  const bin = fs.mkdtempSync(path.join(tmp, "bin-"));
  fs.writeFileSync(
    path.join(bin, "tailscale"),
    `#!/bin/sh\necho '{"Self":{"DNSName":"hatchery-org-app.levinkeller.local.","TailscaleIPs":["fd7a:115c::9","100.64.0.9"]}}'\n`,
    { mode: 0o755 },
  );
  const env = { HATCHERY_COMPUTE_SSH: fakeSsh(), FAKE_SSH_LOG: path.join(tmp, "ssh-ip.log"), HATCHERY_AGENT_NAME: "orch-ip", PATH: `${bin}:${process.env.PATH}` };
  const s = startShim(env);
  try {
    const m = (await s.tool("create", {})).data.machine.name;
    const p = await freePort();
    const st = await s.tool("forward", { action: "start", port: p, machine: m });
    assert.ok(!st.isError, st.data);
    assert.equal(st.data.url, `http://hatchery-org-app.levinkeller.local:${p}`);
    assert.equal(st.data.urlIp, `http://100.64.0.9:${p}`);
    await s.tool("forward", { action: "stop", port: p });
    await s.tool("destroy", { machine: m });
  } finally {
    await s.close();
  }
});
