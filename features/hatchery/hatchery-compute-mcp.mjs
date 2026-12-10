#!/usr/bin/env node
// hatchery-compute-mcp — stdio MCP server inside a hatchery drone.
//
// Lets the Claude Code session rent and manage its own servers (create, list,
// destroy; root over ssh) through the per-drone socket
// /var/run/hatchery-sockets/compute.sock (served by the creds-service on the
// host, which holds the provider token and enforces the hard limits). This shim
// only translates MCP tool calls into HTTP requests on that socket, and keeps
// the per-machine SSH keys + ssh config in ~/.ssh, so `ssh <alias>` just works.
//
// Each session has an agent name (HATCHERY_AGENT_NAME, else s-<6 chars of a
// random id): sent with create (who made the machine) and the default for the
// optional /work/<name> convention on a machine.
//
// `forward` runs supervised `ssh -N -L 0.0.0.0:<port>:localhost:<port>` tunnels
// from the drone to a machine (the drone is in the tailnet, the machine is not).
// They are detached from this process: they live as long as the drone, and
// stop by themselves when their machine is gone. State:
// ~/.ssh/hatchery-compute/forwards.json.
//
// Zero dependencies, Node >= 20. See docs/compute.mdx.

import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const VERSION = "1.18.0";
const PROTOCOL_VERSION = "2025-06-18";
const SOCKET = process.env.HATCHERY_COMPUTE_SOCKET || "/var/run/hatchery-sockets/compute.sock";
const SESSION_ID = randomUUID();
const SELF = fileURLToPath(import.meta.url);
const WORKDIR_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** This session's agent name: who created a machine, and the default folder /work/<AGENT> by convention. */
const AGENT =
  process.env.HATCHERY_AGENT_NAME && WORKDIR_RE.test(process.env.HATCHERY_AGENT_NAME)
    ? process.env.HATCHERY_AGENT_NAME
    : `s-${SESSION_ID.replace(/-/g, "").slice(0, 6)}`;
const FOLDER = `/work/${AGENT}`;
const SSH_BIN = process.env.HATCHERY_COMPUTE_SSH || "ssh";
const FORWARD_CHECK_MS = Number(process.env.HATCHERY_FORWARD_CHECK_MS) || 60_000;
const FORWARD_WAIT_MS = Number(process.env.HATCHERY_FORWARD_WAIT_MS) || 20_000;

if (process.argv.includes("--version")) {
  console.log(`hatchery-compute-mcp ${VERSION}`);
  process.exit(0);
}
if (process.argv.includes("--agent-name")) {
  console.log(AGENT);
  process.exit(0);
}

// ---------------------------------------------------------------------------
// HTTP over the Unix socket
// ---------------------------------------------------------------------------

const NOT_ENABLED =
  `hatchery-compute is not enabled for this drone: ${SOCKET} does not exist. ` +
  "The hatchery host needs a \"compute\" block in config.json (plus the provider token) " +
  "and the drone must be (re)started afterwards. Do the work locally, or ask the user to enable compute.";

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function api(method, urlPath, body) {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(SOCKET)) return reject(new ApiError(0, NOT_ENABLED));
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      {
        socketPath: SOCKET,
        method,
        path: urlPath,
        headers: {
          Accept: "application/json",
          ...(payload !== undefined
            ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) }
            : {}),
        },
      },
      (res) => {
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (raw += c));
        res.on("end", () => {
          let data;
          try {
            data = raw ? JSON.parse(raw) : {};
          } catch {
            data = { raw };
          }
          const status = res.statusCode || 0;
          if (status >= 400) {
            const msg = (data && (data.error || data.message)) || raw || res.statusMessage || "request failed";
            return reject(new ApiError(status, String(msg)));
          }
          resolve(data);
        });
      },
    );
    req.on("error", (err) => {
      if (err.code === "ENOENT") return reject(new ApiError(0, NOT_ENABLED));
      if (err.code === "ECONNREFUSED")
        return reject(
          new ApiError(0, `Cannot reach ${SOCKET} (connection refused) — is hatchery-creds running on the host? Tell the user.`),
        );
      reject(new ApiError(0, `Cannot reach ${SOCKET}: ${err.message}`));
    });
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

// ---------------------------------------------------------------------------
// SSH keys + config (~/.ssh/hatchery-compute)
// ---------------------------------------------------------------------------

const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function sshDir() {
  return path.join(os.homedir(), ".ssh");
}
function hcDir() {
  return path.join(sshDir(), "hatchery-compute");
}
function hcConfigPath() {
  return path.join(hcDir(), "config");
}

/** ssh alias for a machine. Machine names already start with "hc-"; don't double it. */
function aliasFor(name) {
  return name.startsWith("hc-") ? name : `hc-${name}`;
}

const INCLUDE_LINE = "Include ~/.ssh/hatchery-compute/config";

function ensureDirs() {
  fs.mkdirSync(sshDir(), { recursive: true, mode: 0o700 });
  fs.mkdirSync(hcDir(), { recursive: true, mode: 0o700 });
  fs.chmodSync(hcDir(), 0o700);
}

function ensureInclude() {
  const p = path.join(sshDir(), "config");
  let cur = "";
  try {
    cur = fs.readFileSync(p, "utf8");
  } catch {}
  const lines = cur.split("\n");
  if (lines[0] === INCLUDE_LINE) return;
  // Include must come before any Host block to apply globally; move it to the top.
  const rest = lines.filter((l) => l.trim() !== INCLUDE_LINE).join("\n");
  fs.writeFileSync(p, `${INCLUDE_LINE}\n${rest.startsWith("\n") || rest === "" ? "" : "\n"}${rest}`, { mode: 0o600 });
}

function readHcConfig() {
  try {
    return fs.readFileSync(hcConfigPath(), "utf8");
  } catch {
    return "";
  }
}

function blockRe(name) {
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`# >>> ${esc}\\n[\\s\\S]*?# <<< ${esc}\\n?`, "g");
}

function writeHcConfig(text) {
  fs.writeFileSync(hcConfigPath(), text, { mode: 0o600 });
}

/** Store a machine's key + Host block. Returns the alias, or null if nothing was stored. */
function storeMachine(m) {
  if (!m || typeof m.name !== "string" || !SAFE_NAME.test(m.name) || !m.privateKey) return null;
  ensureDirs();
  const keyPath = path.join(hcDir(), m.name);
  let key = String(m.privateKey);
  if (!key.endsWith("\n")) key += "\n";
  try {
    fs.unlinkSync(keyPath); // writeFileSync's mode only applies on create
  } catch {}
  fs.writeFileSync(keyPath, key, { mode: 0o600 });
  const alias = aliasFor(m.name);
  const block =
    `# >>> ${m.name}\n` +
    `Host ${alias}\n` +
    `  HostName ${m.ip}\n` +
    `  User ${m.sshUser || "root"}\n` +
    `  IdentityFile ${keyPath}\n` +
    `  IdentitiesOnly yes\n` +
    `  StrictHostKeyChecking no\n` +
    `  UserKnownHostsFile /dev/null\n` +
    `  LogLevel ERROR\n` +
    `# <<< ${m.name}\n`;
  const cur = readHcConfig().replace(blockRe(m.name), "");
  writeHcConfig(cur + block);
  ensureInclude();
  return alias;
}

function forgetMachine(name) {
  if (typeof name !== "string" || !SAFE_NAME.test(name)) return;
  try {
    fs.unlinkSync(path.join(hcDir(), name));
  } catch {}
  const cur = readHcConfig();
  if (cur) writeHcConfig(cur.replace(blockRe(name), ""));
}

function knownMachines() {
  return [...readHcConfig().matchAll(/^# >>> (\S+)$/gm)].map((x) => x[1]);
}

/** Hatchery environments (v2) have no local checkout: git runs on the machine via the forwarded session. */
function envGitHint(alias) {
  return (
    `In this environment clone and push ON the machine, inside an ssh session from here: ` +
    `\`ssh ${alias} 'mkdir -p ${FOLDER} && cd ${FOLDER} && git clone https://github.com/<org>/<repo>'\`, later \`git push\` the same way. ` +
    `Credentials exist only while that ssh connection is open (revoked afterwards); only the project's repos are allowed.`
  );
}

/** Store the key, strip it from what the model sees, and say how to connect. */
function presentMachine(m) {
  if (!m || typeof m !== "object") return m;
  const { privateKey, ...rest } = m;
  if (rest.state === "booting") {
    return { ...rest, notice: `booting for ${rest.bootingSec ?? "?"} s (usually 1-3 min); create returns once it is ready.` };
  }
  let alias = null;
  try {
    alias = storeMachine(m);
  } catch (err) {
    return { ...rest, sshSetupError: `could not write SSH key/config: ${err.message}` };
  }
  if (!alias) return rest;
  return {
    ...rest,
    sshAlias: alias,
    sshCommand: `ssh ${alias}`,
    dockerHost: `ssh://${alias}`,
    keyFile: path.join(hcDir(), m.name),
    ...(process.env.HATCHERY_KIND === "env" ? { gitOnMachine: envGitHint(alias) } : {}),
    ...(m.tailnetHost ? { previewUrl: `http://${m.tailnetHost}:<port>` } : {}),
  };
}

// ---------------------------------------------------------------------------
// Port forwards (drone -> machine), supervised, detached from this session
// ---------------------------------------------------------------------------

function forwardsPath() {
  return path.join(hcDir(), "forwards.json");
}
function forwardLog(port) {
  return path.join(hcDir(), `forward-${port}.log`);
}

function readForwards() {
  try {
    const v = JSON.parse(fs.readFileSync(forwardsPath(), "utf8"));
    return Array.isArray(v.forwards) ? v.forwards : [];
  } catch {
    return [];
  }
}

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Read-modify-write of forwards.json under a lock dir (shims and supervisors write it). */
function updateForwards(fn) {
  ensureDirs();
  const lock = `${forwardsPath()}.lock`;
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      let stale = Date.now() > deadline;
      try {
        stale ||= Date.now() - fs.statSync(lock).mtimeMs > 10_000;
      } catch {}
      if (stale) {
        try {
          fs.rmdirSync(lock);
        } catch {}
        continue;
      }
      sleepSync(15);
    }
  }
  try {
    const list = readForwards();
    const r = fn(list);
    const tmp = `${forwardsPath()}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({ forwards: list }, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, forwardsPath());
    return r;
  } finally {
    try {
      fs.rmdirSync(lock);
    } catch {}
  }
}

function alive(pid, mark) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (err) {
    if (err.code !== "EPERM") return false;
  }
  if (!mark) return true;
  try {
    // After a drone restart a pid may belong to something else.
    return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(mark);
  } catch {
    return true;
  }
}

const supervisorAlive = (f) => alive(f.pid, "--forward-supervisor");

function portFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.listen({ port, host: "0.0.0.0", exclusive: true }, () => srv.close(() => resolve(true)));
  });
}

function portAnswers(port) {
  return new Promise((resolve) => {
    const s = net.connect({ port, host: "127.0.0.1" });
    const done = (v) => {
      s.destroy();
      resolve(v);
    };
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
    s.setTimeout(1000, () => done(false));
  });
}

let hostNameCache = null;
let hostIpCache;
function tailscaleSelf() {
  try {
    const st = JSON.parse(execFileSync("tailscale", ["status", "--json"], { timeout: 3000, stdio: ["ignore", "pipe", "ignore"] }).toString());
    return st.Self || null;
  } catch {
    return null;
  }
}
/** This drone's name in the tailnet (MagicDNS name if any), else its hostname. */
function droneHost() {
  if (hostNameCache) return hostNameCache;
  const self = tailscaleSelf();
  const name = String((self && (self.DNSName || self.HostName)) || "").replace(/\.$/, "");
  hostNameCache = name || os.hostname();
  return hostNameCache;
}
/**
 * This drone's tailnet IPv4. The iOS simulator cannot open *.local names (iOS
 * treats .local as mDNS), so forward also returns the URL with the IP.
 */
function droneIp() {
  if (hostIpCache !== undefined) return hostIpCache;
  const self = tailscaleSelf();
  const ips = (self && Array.isArray(self.TailscaleIPs) ? self.TailscaleIPs : []).map(String);
  hostIpCache = ips.find((ip) => /^\d+\.\d+\.\d+\.\d+$/.test(ip)) || null;
  return hostIpCache;
}

function forwardView(f) {
  const sup = supervisorAlive(f);
  return {
    port: f.port,
    machine: f.machine,
    remotePort: f.remotePort,
    url: `http://${droneHost()}:${f.port}`,
    ...(droneIp() ? { urlIp: `http://${droneIp()}:${f.port}` } : {}),
    running: sup,
    sshUp: sup && alive(f.sshPid),
    restarts: f.restarts || 0,
    startedAt: f.startedAt,
    ...(f.lastError ? { lastError: f.lastError } : {}),
  };
}

/** The machine a forward goes to: the named one, or the drone's only machine. */
async function forwardTarget(name) {
  const listed = await api("GET", "/machines");
  const machines = (listed.machines || []).filter((x) => x && x.name);
  if (!name) {
    if (machines.length === 1) name = machines[0].name;
    else if (!machines.length) throw new Error("This drone has no machine; create one first.");
    else throw new Error(`Several machines (${machines.map((m) => m.name).join(", ")}): pass machine.`);
  }
  if (!SAFE_NAME.test(name)) throw new Error(`invalid machine name ${name}`);
  const m = machines.find((x) => x.name === name);
  if (!m) throw new Error(`machine ${name} is not one of this drone's machines (see list)`);
  if (!knownMachines().includes(name)) presentMachine(m);
  if (!knownMachines().includes(name)) throw new Error(`no ssh key for ${name} in this drone (is it still booting?); call list`);
  return name;
}

function validPort(v, name, min) {
  if (!Number.isInteger(v) || v < min || v > 65535) {
    throw new Error(`${name} must be an integer ${min}-65535${min > 1 ? " (ports below 1024 are not forwarded)" : ""}`);
  }
  return v;
}

function spawnSupervisor(port) {
  const child = spawn(process.execPath, [SELF, "--forward-supervisor", String(port)], {
    detached: true,
    stdio: "ignore",
    env: process.env,
  });
  child.unref();
  return child.pid;
}

async function forwardStart(a) {
  const port = validPort(a.port, "port", 1024);
  const machine = await forwardTarget(a.machine);
  const remotePort = a.remote_port === undefined ? port : validPort(a.remote_port, "remote_port", 1);
  const existing = readForwards().find((f) => f.port === port);
  if (existing && supervisorAlive(existing)) {
    throw new Error(`port ${port} is already forwarded (to ${existing.machine}:${existing.remotePort}); stop it first or pick another port`);
  }
  if (!(await portFree(port))) {
    throw new Error(`port ${port} is already in use in this drone (something listens on it); pick another port`);
  }
  const entry = { port, machine, remotePort, alias: aliasFor(machine), startedAt: new Date().toISOString(), restarts: 0, pid: 0, sshPid: 0 };
  updateForwards((l) => {
    const i = l.findIndex((f) => f.port === port);
    if (i >= 0) l.splice(i, 1);
    l.push(entry);
  });
  try {
    fs.rmSync(forwardLog(port), { force: true });
  } catch {}
  const pid = spawnSupervisor(port);
  updateForwards((l) => {
    const f = l.find((x) => x.port === port);
    if (f) f.pid = pid;
  });
  const deadline = Date.now() + FORWARD_WAIT_MS;
  let up = false;
  while (Date.now() < deadline) {
    if (await portAnswers(port)) {
      up = true;
      break;
    }
    if (!alive(pid)) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  const cur = readForwards().find((f) => f.port === port);
  if (!up && (!cur || !alive(pid))) {
    let log = "";
    try {
      log = fs.readFileSync(forwardLog(port), "utf8").trim().split("\n").slice(-5).join("\n");
    } catch {}
    throw new Error(`forward ${port} -> ${machine}:${remotePort} did not come up${log ? `: ${log}` : ""}`);
  }
  return {
    ...forwardView(cur || { ...entry, pid }),
    state: up ? "up" : "starting (ssh keeps retrying)",
    note:
      `Open ${`http://${droneHost()}:${port}`} (this drone's tailnet name). The service on ${machine} must listen on ` +
      `port ${remotePort} (localhost is enough). The tunnel restarts by itself if it drops and stops when ${machine} is gone.`,
  };
}

function forwardList() {
  const all = readForwards();
  const dead = all.filter((f) => !supervisorAlive(f));
  if (dead.length) updateForwards((l) => l.splice(0, l.length, ...l.filter((f) => supervisorAlive(f))));
  return {
    forwards: all.filter((f) => !dead.includes(f)).map(forwardView),
    ...(dead.length ? { removed: dead.map((f) => ({ port: f.port, machine: f.machine, why: f.lastError || "supervisor no longer running" })) } : {}),
    host: droneHost(),
  };
}

async function forwardStop(a) {
  const port = validPort(a.port, "port", 1);
  const f = updateForwards((l) => {
    const i = l.findIndex((x) => x.port === port);
    return i >= 0 ? l.splice(i, 1)[0] : null;
  });
  if (!f) throw new Error(`no forward on port ${port} (see forward {action:"list"})`);
  for (const pid of [f.pid, f.sshPid]) {
    if (pid && alive(pid)) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {}
    }
  }
  for (let i = 0; i < 30 && (await portAnswers(port)); i++) await new Promise((r) => setTimeout(r, 100));
  return { stopped: port, machine: f.machine };
}

/**
 * `hatchery-compute-mcp --forward-supervisor <port>`: keeps one tunnel up.
 * Restarts ssh with backoff (1 s doubling to 30 s, reset after a minute up);
 * exits when its entry is removed (stop), or removes it and exits when the
 * machine is gone (no ssh config, not listed).
 */
async function supervise(port) {
  let child = null;
  let stopping = false;
  const mine = () => readForwards().find((f) => f.port === port && (f.pid === process.pid || f.pid === 0));
  for (let i = 0; i < 50 && !mine(); i++) await new Promise((r) => setTimeout(r, 100));
  const quit = (why) => {
    stopping = true;
    if (child) {
      try {
        child.kill("SIGTERM");
      } catch {}
    }
    if (why) {
      updateForwards((l) => {
        const i = l.findIndex((f) => f.port === port && f.pid === process.pid);
        if (i >= 0) l.splice(i, 1);
      });
      try {
        fs.appendFileSync(forwardLog(port), `stopped: ${why}\n`);
      } catch {}
    }
    process.exit(0);
  };
  process.on("SIGTERM", () => quit(null));
  process.on("SIGINT", () => quit(null));
  let entry = mine();
  if (!entry) return quit(null);

  const check = async () => {
    const e = mine();
    if (!e) return quit(null);
    if (!knownMachines().includes(e.machine)) return quit(`${e.machine} is gone`);
    if (!fs.existsSync(SOCKET)) return;
    try {
      const r = await api("GET", "/machines");
      const m = (r.machines || []).find((x) => x && x.name === e.machine);
      if (!m) return quit(`${e.machine} is gone`);
    } catch {}
  };
  setInterval(() => void check(), FORWARD_CHECK_MS);

  let backoff = 1000;
  const run = () => {
    if (stopping) return;
    entry = mine();
    if (!entry) return quit(null);
    const log = fs.openSync(forwardLog(port), "a");
    const started = Date.now();
    child = spawn(
      SSH_BIN,
      [
        "-F", hcConfigPath(),
        "-N",
        "-o", "ExitOnForwardFailure=yes",
        "-o", "ServerAliveInterval=15",
        "-o", "ServerAliveCountMax=3",
        "-o", "BatchMode=yes",
        "-L", `0.0.0.0:${port}:localhost:${entry.remotePort}`,
        entry.alias || aliasFor(entry.machine),
      ],
      { stdio: ["ignore", log, log] },
    );
    fs.closeSync(log);
    const sshPid = child.pid;
    updateForwards((l) => {
      const f = l.find((x) => x.port === port && x.pid === process.pid);
      if (f) f.sshPid = sshPid;
    });
    child.on("exit", (code, signal) => {
      child = null;
      if (stopping) return;
      if (Date.now() - started > 60_000) backoff = 1000;
      updateForwards((l) => {
        const f = l.find((x) => x.port === port && x.pid === process.pid);
        if (f) {
          f.restarts = (f.restarts || 0) + 1;
          f.sshPid = 0;
          f.lastError = `ssh exited (${signal || `code ${code}`}) at ${new Date().toISOString()}`;
        }
      });
      setTimeout(run, backoff);
      backoff = Math.min(backoff * 2, 30_000);
    });
  };
  await check();
  run();
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

const str = (description, extra = {}) => ({ type: "string", description, ...extra });
const MACHINE = str("Machine name as returned by create/list (e.g. \"hc-mydrone-ab12cd34\").");
const NO_ARGS = { type: "object", properties: {}, additionalProperties: false };

const TOOLS = [
  {
    name: "list",
    description:
      "Your drone's machines: name, sshAlias, type, cores/RAM, eurPerHour, costEur so far, expiresAt, purpose, who created " +
      "it (agent), and information on load (load1/5/15, loadAvg60m, memUsedPct, oomKills60m, sshSessions), billing " +
      "(paidUntil, minutesLeftInPaidHour) and idleMinutes. Also sets up `ssh <sshAlias>` for each and forgets machines " +
      "that are gone. Other sessions of this drone may have machines here too.",
    inputSchema: NO_ARGS,
    run: async () => {
      const r = await api("GET", "/machines");
      const machines = Array.isArray(r.machines) ? r.machines : [];
      const live = new Set(machines.map((m) => m && m.name));
      for (const n of knownMachines()) if (!live.has(n)) forgetMachine(n);
      return { ...r, yourAgentName: AGENT, machines: machines.map(presentMachine) };
    },
  },
  {
    name: "create",
    description:
      "Rent a new server (Hetzner Cloud; root over ssh, Docker, git) and wait until it is ready (1-3 min). Returns its " +
      "name, sshAlias (`ssh <sshAlias>` just works), ip, type, cores/RAM and eurPerHour. Every call is a NEW machine — " +
      "check `list` first if one you already have will do. Default type: the host's default (cx53: 16 vCPU / 32 GB); " +
      "if it has no capacity the host tries other locations and other 32 GB types by itself (`note` says so). " +
      "A type you name is tried in every location, nothing else. A 403 is a hard limit (machines per drone, budget, " +
      "cores): the message says which.",
    inputSchema: {
      type: "object",
      properties: {
        type: str("Machine type from offers, e.g. \"ccx43\". Omit for the default."),
        name: str("Optional short label for the machine name (hc-<drone>-<name>), e.g. \"build\", \"pg\": [a-z0-9-], max 20.", {
          pattern: "^[a-z0-9](?:[a-z0-9-]{0,18}[a-z0-9])?$",
        }),
        purpose: str("Optional: what it is for, shown in list and the host log."),
        max_hours: {
          type: "number",
          description: "Hard lifetime in hours (default and maximum from the host config, normally 10 / 12). It is deleted then, whatever runs.",
          minimum: 0.1,
        },
      },
      additionalProperties: false,
    },
    run: async (a) => {
      const body = { agent: AGENT };
      for (const k of ["type", "name", "purpose", "max_hours"]) if (a[k] !== undefined) body[k] = a[k];
      const r = await api("POST", "/machines", body);
      return { ...r, machine: presentMachine(r.machine) };
    },
  },
  {
    name: "destroy",
    description:
      "Delete a machine now (everything on it is gone; fetch what you need first). Returns the final cost. Hetzner bills " +
      "every started hour, so deleting early in an hour saves nothing — but a machine you no longer need should not run " +
      "on for hours.",
    inputSchema: {
      type: "object",
      properties: { machine: MACHINE },
      required: ["machine"],
      additionalProperties: false,
    },
    run: async (a) => {
      try {
        const r = await api("DELETE", `/machines/${encodeURIComponent(a.machine)}`);
        forgetMachine(a.machine);
        return r;
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) forgetMachine(a.machine);
        throw err;
      }
    },
  },
  {
    name: "exec",
    description:
      "Convenience: run a shell command on a machine as root and return exitCode, stdout, stderr (each capped at 64 KiB, " +
      "tail kept). Plain `ssh <sshAlias> '...'` from Bash does the same and streams. `workdir` runs it in /work/<workdir> " +
      "(created as a push-ready git repo by hatchery-workdir, with its .hatchery-env sourced and the folder's Node version on " +
      "PATH). background: true starts it detached (dev server, watcher) and returns pid + log file at once.",
    inputSchema: {
      type: "object",
      properties: {
        machine: MACHINE,
        command: str("Shell command, e.g. \"pnpm install && pnpm test\"."),
        workdir: str(`Folder under /work, e.g. "${AGENT}".`, { pattern: WORKDIR_RE.source }),
        timeout_sec: { type: "number", description: "Kill the command after this many seconds (default 600, max 3600).", minimum: 1 },
        background: { type: "boolean", description: "Start detached (setsid nohup, own process group) and return at once with pid + log path." },
        log_name: str("background only: log file name (default bg-<timestamp>), e.g. \"dev\".", { pattern: WORKDIR_RE.source }),
      },
      required: ["machine", "command"],
      additionalProperties: false,
    },
    run: (a) =>
      api("POST", `/machines/${encodeURIComponent(a.machine)}/exec`, {
        command: a.command,
        ...(a.workdir !== undefined ? { workdir: a.workdir } : {}),
        ...(a.timeout_sec !== undefined ? { timeout_sec: a.timeout_sec } : {}),
        ...(a.background !== undefined ? { background: a.background } : {}),
        ...(a.log_name !== undefined ? { log_name: a.log_name } : {}),
      }),
  },
  {
    name: "forward",
    description:
      "Reach a service on a machine (dev server, preview, DB UI): a supervised `ssh -L 0.0.0.0:<port>:localhost:" +
      "<remote_port>` tunnel from this drone, reachable at http://<this drone's tailnet name>:<port>. The machines' " +
      "firewall lets only ssh from the host in, so this is the way to their ports. action \"start\" {port, machine?, " +
      "remote_port?}: machine defaults to your only machine, remote_port to port; ports < 1024 and ports already used in " +
      "this drone are refused. The tunnel restarts if it drops, outlives this session and stops when the machine is gone. " +
      "\"list\": forwards with URL. \"stop\" {port}. `urlIp` uses this drone's tailnet IP: use it for the iOS simulator.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["start", "list", "stop"] },
        port: { type: "integer", description: "Port in this drone (>= 1024).", minimum: 1024, maximum: 65535 },
        machine: MACHINE,
        remote_port: { type: "integer", description: "Port the service listens on on the machine (default = port).", minimum: 1, maximum: 65535 },
      },
      required: ["action"],
      additionalProperties: false,
    },
    run: async (a) => {
      if (a.action === "start") return forwardStart(a);
      if (a.action === "list") return forwardList();
      if (a.action === "stop") return forwardStop(a);
      throw new Error(`unknown action ${a.action}: start, list or stop`);
    },
  },
  {
    name: "offers",
    description:
      "Machine types you may rent (within the host's limits): cores, RAM, disk, EUR per started hour, x86/arm, " +
      "shared/dedicated vCPU, locations. Also the limits (machines per drone, daily budget, max cores, max hours). " +
      "`overCoreLimit: true` = the Hetzner project's own core limit will probably refuse it (learned from refusals).",
    inputSchema: NO_ARGS,
    run: () => api("GET", "/offers"),
  },
  {
    name: "host_status",
    description:
      "Information: load of the hatchery host this drone runs on (load average, cores, free RAM/disk, running drones), " +
      "today's compute spend and budget left, and your machines with their load and billing. Load numbers older than " +
      "60 s are measured afresh.",
    inputSchema: NO_ARGS,
    run: () => api("GET", "/host_status"),
  },
];

function textResult(obj, isError = false) {
  let text = typeof obj === "string" ? obj : JSON.stringify(obj, null, 2);
  if (obj && typeof obj === "object" && typeof obj.notice === "string") text = `NOTICE: ${obj.notice}\n\n${text}`;
  return { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) };
}

async function callTool(name, args) {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) return textResult(`Unknown tool: ${name}`, true);
  args = args && typeof args === "object" ? args : {};
  const local = name === "forward" && (args.action === "list" || args.action === "stop");
  if (!local && !fs.existsSync(SOCKET)) return textResult(NOT_ENABLED, true);
  for (const req of tool.inputSchema.required || []) {
    if (args[req] === undefined || args[req] === null || args[req] === "")
      return textResult(`Missing required argument "${req}" for ${name}.`, true);
  }
  try {
    return textResult(await tool.run(args));
  } catch (err) {
    if (err instanceof ApiError) {
      if (err.status === 0) return textResult(err.message, true);
      return textResult(`Error (HTTP ${err.status}): ${err.message}`, true);
    }
    return textResult(`Error: ${err && err.message ? err.message : String(err)}`, true);
  }
}

// ---------------------------------------------------------------------------
// JSON-RPC over stdio
// ---------------------------------------------------------------------------

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

async function handle(msg) {
  const { id, method, params } = msg;
  const isRequest = id !== undefined && id !== null;
  const reply = (result) => isRequest && send({ jsonrpc: "2.0", id, result });
  const fail = (code, message) => isRequest && send({ jsonrpc: "2.0", id, error: { code, message } });

  switch (method) {
    case "initialize":
      return reply({
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: "hatchery-compute", version: VERSION },
        instructions:
          "Rent your own servers for installs, builds, test suites, docker compose stacks and anything else heavy: create " +
          "gives you a machine with root ssh (`ssh <sshAlias>`), destroy gives it back, list shows what you have. Edit code " +
          "here, run the heavy part there. Reach services on a machine with forward. See the hatchery-compute skill.",
      });
    case "notifications/initialized":
    case "notifications/cancelled":
      return;
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
    case "tools/call":
      return reply(await callTool(params && params.name, params && params.arguments));
    default:
      if (typeof method === "string" && method.startsWith("notifications/")) return;
      return fail(-32601, `Method not found: ${method}`);
  }
}

const supIdx = process.argv.indexOf("--forward-supervisor");
if (supIdx >= 0) {
  await supervise(Number(process.argv[supIdx + 1]));
} else {
  startStdio();
}

function startStdio() {
  let pending = 0;
  let closed = false;
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    }
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
      return send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
    }
    pending++;
    handle(msg)
      .catch((err) => {
        if (msg.id !== undefined && msg.id !== null)
          send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: String(err && err.message) } });
      })
      .finally(() => {
        pending--;
        if (closed && pending === 0) process.exit(0);
      });
  });
  // Let in-flight calls (a create can take minutes) answer before exiting.
  rl.on("close", () => {
    closed = true;
    if (pending === 0) process.exit(0);
  });
}
