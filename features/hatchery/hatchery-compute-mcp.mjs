#!/usr/bin/env node
// hatchery-compute-mcp — stdio MCP server inside a hatchery drone.
//
// Gives the Claude Code session the drone's shared work machine (one per drone,
// every agent in its own /work/<agent>) through the per-drone socket /var/run/hatchery-sockets/compute.sock (served by the
// creds-service on the host, which holds every real credential and enforces
// every limit). This shim only translates MCP tool calls into HTTP requests on
// that socket, and keeps the per-machine SSH keys + ssh config in ~/.ssh.
//
// Several Claude Code sessions (orchestrators) of one drone share its machine:
// each session gets its own agent name (HATCHERY_AGENT_NAME, else s-<6 chars of
// its run id) and so its own /work/<name>, port range and compose project.
//
// `forward` runs supervised `ssh -N -L 0.0.0.0:<port>:localhost:<port>` tunnels
// from the drone to a machine (the drone is in the tailnet, the machine need not
// be). They are detached from this process: they live as long as the drone, and
// stop by themselves when their machine is gone or retiring. State:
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

const VERSION = "1.16.0";
const PROTOCOL_VERSION = "2025-06-18";
const SOCKET = process.env.HATCHERY_COMPUTE_SOCKET || "/var/run/hatchery-sockets/compute.sock";
const HEARTBEAT_MS = Number(process.env.HATCHERY_COMPUTE_HEARTBEAT_MS) || 60_000;
const RUN_ID = randomUUID();
const SELF = fileURLToPath(import.meta.url);
const WORKDIR_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** This session's agent name = its folder /work/<AGENT> on the shared machine. */
const AGENT =
  process.env.HATCHERY_AGENT_NAME && WORKDIR_RE.test(process.env.HATCHERY_AGENT_NAME)
    ? process.env.HATCHERY_AGENT_NAME
    : `s-${RUN_ID.replace(/-/g, "").slice(0, 6)}`;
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

function api(method, urlPath, body, { withRun = true } = {}) {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(SOCKET)) return reject(new ApiError(0, NOT_ENABLED));
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      {
        socketPath: SOCKET,
        method,
        path: urlPath,
        headers: {
          ...(withRun ? { "X-Hatchery-Run": RUN_ID } : {}),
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

function heartbeat() {
  if (!fs.existsSync(SOCKET)) return;
  api("POST", "/heartbeat").catch(() => {});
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
    `\`ssh ${alias} 'cd ${FOLDER} && git clone https://github.com/<org>/<repo>'\`, later \`git push\` the same way. ` +
    `Credentials exist only while that ssh connection is open (revoked afterwards); only the project's repos are allowed.`
  );
}

/** Store the key, strip it from what the model sees, and tell it how to connect. */
function presentMachine(m) {
  if (!m || typeof m !== "object") return m;
  const { privateKey, ...raw } = m;
  const rest = { ...raw, ...(typeof raw.notice === "string" ? { notice: personal(raw.notice) + forwardsHint(raw.name, raw.replacedBy) } : {}) };
  if (raw.state === "booting") {
    // Not usable yet: no ssh setup, but say clearly that it is coming.
    return {
      ...rest,
      notice:
        `BOOTING for ${raw.bootingSec ?? "?"} s (not ready yet, usually 1-3 min). Do NOT create another machine: create waits ` +
        `for this one and returns it (reused: true). Or call list again in a minute.`,
    };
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
    yourFolder: FOLDER,
    howToUse:
      `Shared work machine of this drone (other orchestrators use it too): work only in your folder ${FOLDER}. ` +
      `Once: \`ssh ${alias} hatchery-workdir ${AGENT}\` (also writes ${FOLDER}/.hatchery-env: your ports $PORT_BASE..$PORT_MAX ` +
      `and COMPOSE_PROJECT_NAME). Push code: \`git push --no-verify ${alias}:${FOLDER} HEAD:refs/heads/main\` (updates the checkout there), then ` +
      `install/build/test there: \`ssh ${alias} 'cd ${FOLDER} && . ./.hatchery-env && eval "$(hatchery-node env)" && pnpm install && pnpm test'\` ` +
      `(exec with workdir "${AGENT}" does both for you; hatchery-node puts the Node version of the folder's .nvmrc / ` +
      `.node-version / package.json engines on PATH, with pnpm/yarn via corepack). Long-running things (dev server, watcher): ` +
      `exec with background: true. Never use fixed ports; prefix docker names with your folder name. ` +
      `Docker: \`DOCKER_HOST=ssh://${alias} docker ...\`. Reach a service in the browser: forward {action:"start", port}. ` +
      `Fetch results back promptly: \`git fetch ${alias}:${FOLDER} <branch>\` — the machine is deleted when idle at the end ` +
      `of a paid hour. Do not destroy it yourself.`,
  };
}

/** Server texts say /work/<agent>; this session's folder is known. */
function personal(text) {
  return String(text).replace(/\/work\/<agent>/g, FOLDER).replace(/hatchery-workdir <agent>/g, `hatchery-workdir ${AGENT}`);
}

// ---------------------------------------------------------------------------
// What this session last saw: the drone's active machine (implicit `from`)
// ---------------------------------------------------------------------------

let lastSeen = null;

function noteSeen(result) {
  if (!result || typeof result !== "object") return;
  if (Array.isArray(result.machines)) {
    const act = result.machines.find((m) => m && m.active) || result.machines.find((m) => m && !m.retiring);
    if (act) lastSeen = act.name;
  } else if (result.machine && result.machine.name && !result.machine.retiring) {
    lastSeen = result.machine.name;
  }
  if (typeof result.replacedBy === "string") lastSeen = result.replacedBy;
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

/** Forwards of this drone that point at `machine` (for handover notices). */
function forwardsHint(machine, replacedBy) {
  const ports = readForwards().filter((f) => f.machine === machine).map((f) => f.port);
  if (!ports.length) return "";
  const to = replacedBy || "the new machine";
  return ` Your port forwards ${ports.join(", ")} go to this retiring machine: forward {action:"start", port, machine:"${to}"} for each on ${to}.`;
}

/** This session's port range on `machine` (from /work/<AGENT>/.hatchery-env, created if needed). */
const rangeCache = new Map();
async function portRange(machine) {
  if (rangeCache.has(machine)) return rangeCache.get(machine);
  const r = await api("POST", `/machines/${encodeURIComponent(machine)}/exec`, {
    command: 'echo "${PORT_BASE:-} ${PORT_MAX:-}"',
    workdir: AGENT,
    timeout_sec: 60,
  });
  const [base, max] = String(r.stdout || "").trim().split(/\s+/).map(Number);
  const range = Number.isInteger(base) && Number.isInteger(max) && base >= 1024 ? { base, max } : null;
  if (range) rangeCache.set(machine, range);
  return range;
}

async function activeMachine() {
  if (lastSeen) return lastSeen;
  const r = await api("GET", "/machines");
  noteSeen(r);
  if (!lastSeen) throw new Error("This drone has no work machine; call create first.");
  return lastSeen;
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
  let machine = a.machine || (await activeMachine());
  if (!SAFE_NAME.test(machine)) throw new Error(`invalid machine name ${machine}`);
  const listed = await api("GET", "/machines");
  const m = (listed.machines || []).find((x) => x && x.name === machine);
  if (!m) throw new Error(`machine ${machine} is not one of this drone's machines (see list)`);
  if (!knownMachines().includes(machine)) presentMachine(m);
  if (m.retiring) {
    throw new Error(
      `${machine} is retiring; forward to ${m.replacedBy || "the drone's active machine"} instead.` + (m.notice ? ` ${personal(m.notice)}` : ""),
    );
  }
  if (!knownMachines().includes(machine)) throw new Error(`no ssh key for ${machine} in this drone; call list first`);

  let range = null;
  let port = a.port;
  if (port === undefined) {
    range = await portRange(machine).catch(() => null);
    if (!range) throw new Error(`port is required (could not read PORT_BASE from ${machine}:${FOLDER}/.hatchery-env)`);
    const used = new Set(readForwards().map((f) => f.port));
    port = range.base;
    while (used.has(port) && port < range.max) port++;
  }
  validPort(port, "port", 1024);
  const remotePort = a.remote_port === undefined ? port : validPort(a.remote_port, "remote_port", 1);
  const existing = readForwards().find((f) => f.port === port);
  if (existing && supervisorAlive(existing)) {
    throw new Error(`port ${port} is already forwarded (to ${existing.machine}:${existing.remotePort}); stop it first or pick another port`);
  }
  if (!(await portFree(port))) {
    range ??= rangeCache.get(machine) || null;
    throw new Error(
      `port ${port} is already in use in this drone (something listens on it); pick another` +
        (range ? ` from your range ${range.base}..${range.max}` : " port"),
    );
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
  if (range === null && a.port !== undefined) range = rangeCache.get(machine) || null;
  return {
    ...forwardView(cur || { ...entry, pid }),
    state: up ? "up" : "starting (ssh keeps retrying)",
    note:
      `Open ${`http://${droneHost()}:${port}`} (this drone's tailnet name). The service on ${machine} must listen on ` +
      `port ${remotePort} (localhost is enough). The tunnel restarts by itself if it drops and stops when ${machine} retires or is gone.` +
      (range && (port < range.base || port > range.max) ? ` Your folder's port range is ${range.base}..${range.max}; prefer it.` : ""),
  };
}

function forwardList() {
  const all = readForwards();
  const dead = all.filter((f) => !supervisorAlive(f));
  if (dead.length) updateForwards((l) => l.splice(0, l.length, ...l.filter((f) => supervisorAlive(f))));
  const range = lastSeen ? rangeCache.get(lastSeen) : null;
  return {
    forwards: all.filter((f) => !dead.includes(f)).map(forwardView),
    ...(dead.length ? { removed: dead.map((f) => ({ port: f.port, machine: f.machine, why: f.lastError || "supervisor no longer running" })) } : {}),
    host: droneHost(),
    ...(range ? { yourPortRange: `${range.base}..${range.max}` } : {}),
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
 * machine is gone (no ssh config, not listed) or retiring.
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
      const r = await api("GET", "/machines", undefined, { withRun: false });
      const m = (r.machines || []).find((x) => x && x.name === e.machine);
      if (!m) return quit(`${e.machine} is gone`);
      if (m.retiring) return quit(`${e.machine} is retiring${m.replacedBy ? `; forward to ${m.replacedBy}` : ""}`);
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
const MACHINE = str("Machine name as returned by create/list (e.g. \"hc-mydrone-ab12\").");
const AGENT_DIR = `${FOLDER} (this session's own folder; other orchestrators of the drone have their own)`;
const OVERRIDE = {
  type: "boolean",
  description:
    "Only if the machine does NOT show upgradeSuggested and your lead or the user agreed: resize anyway. Logged with your reason " +
    "(createdBecause) and affects every agent of the drone.",
};

const TOOLS = [
  {
    name: "host_status",
    description:
      "Load of the hatchery host this drone runs on (load average, cores, free RAM/disk, running drones), today's compute " +
      "spend/budget, and this drone's work machines with their load (load1/5/15, loadAvg60m, atLimitMinutes, memUsedPct), " +
      "paid hour (paidUntil, minutesLeftInPaidHour), idleMinutes, agents using them, workDirUse (who used which /work folder " +
      "last), active and upgradeSuggested. sampleAgeSec = age of the load numbers; samples older than 60 s are retaken first.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    run: () => api("GET", "/host_status"),
  },
  {
    name: "offers",
    description:
      "Machine types you may rent (only those within the configured limits): cores, RAM, disk, EUR per started hour, " +
      "architecture, shared/dedicated vCPU. Also returns the limits. Default cx53 (16 vCPU / 32 GB, already large); upgrade path " +
      "-> ccx43 -> ccx53 (dedicated vCPU) only on upgradeSuggested. `overCoreLimit: true` = refused for, or larger than, what " +
      "the Hetzner project's core limit still allows (learned from its refusals, see providerLimits): don't pick those.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    run: () => api("GET", "/offers"),
  },
  {
    name: "create",
    description:
      "Get this drone's ONE shared work machine (root SSH, Docker, git). If the drone already has one, it is returned " +
      "(`reused: true`) — call `list` first, usually it exists. Otherwise one is created (default type from the host config, " +
      "normally cx53: 16 vCPU / 32 GB) and the call blocks until it is ready (1-3 minutes); if one is still booting, create " +
      "waits for it. When the default type has no capacity or hits the project limit, the host tries other locations and " +
      "(only if you did not pass type) other types of the same RAM — `note`/`placementNote` say so (\"asked cx53, got cpx51 " +
      "because ...\"); never a smaller machine. A 403 is a budget or Hetzner project limit: stop and ask. You work in " + AGENT_DIR + ": " +
      "`ssh <sshAlias> hatchery-workdir " + AGENT + "` once, then `git push --no-verify <sshAlias>:" + FOLDER + " HEAD:refs/heads/main` and run installs/" +
      "builds/tests there. Do not destroy it: the host deletes it when it is idle at the end of a paid hour. " +
      "There is no second machine: a different one (bigger, or a fresh one because this one is broken) only via resize.",
    inputSchema: {
      type: "object",
      properties: {
        reason: str("Concrete reason, e.g. \"build + e2e suite of PR #42 with postgres via docker compose\". Logged and shown to the user."),
        type: str("Machine type from offers. Omit for the default. Only used when a new machine is created."),
        agent: str(`Folder name /work/<agent> on the machine. Omit: this session's own name "${AGENT}". Sub-agents: "${AGENT}-<sub>".`, {
          pattern: WORKDIR_RE.source,
        }),
        max_hours: {
          type: "number",
          description: "Hard lifetime in hours for a NEW machine (default from the host config). Ignored when the machine is reused.",
          minimum: 0.1,
        },
      },
      required: ["reason"],
      additionalProperties: false,
    },
    run: async (a) => {
      const body = { reason: a.reason, agent: a.agent ?? AGENT };
      for (const k of ["type", "max_hours"]) if (a[k] !== undefined) body[k] = a[k];
      const r = await api("POST", "/machines", body);
      noteSeen(r);
      return { ...r, ...(r.note ? { note: personal(r.note) } : {}), machine: presentMachine(r.machine) };
    },
  },
  {
    name: "list",
    description:
      "This drone's work machines (`active: true` = the one everybody uses, then `retiring` ones) with type, IP, expiry, " +
      "cost so far, why it was created (createdBecause), load (load1/5/15, loadAvg60m, atLimitMinutes, memUsedPct), " +
      "paidUntil/minutesLeftInPaidHour, idleMinutes, agents using it (other orchestrators too), folders in /work and " +
      "upgradeSuggested (+ upgradeReason, suggestedType). Also refreshes the local SSH config so `ssh <sshAlias>` works " +
      "for each, and forgets machines that are gone. Call this first.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    run: async () => {
      const r = await api("GET", "/machines");
      const machines = Array.isArray(r.machines) ? r.machines : [];
      const live = new Set(machines.map((m) => m && m.name));
      for (const n of knownMachines()) if (!live.has(n)) forgetMachine(n);
      noteSeen(r);
      const act = machines.find((m) => m && m.active);
      const retiring = machines.filter((m) => m && m.retiring).map((m) => m.name);
      const booting = machines.filter((m) => m && m.state === "booting").map((m) => m.name);
      return {
        ...r,
        yourAgentName: AGENT,
        yourFolder: FOLDER,
        active: act ? act.name : null,
        ...(booting.length && !act
          ? { booting, bootingNotice: `${booting.join(", ")} is booting: call create (it waits for it and returns it) — never a second machine.` }
          : {}),
        ...(retiring.length
          ? {
              notice:
                `Active work machine: ${act ? `${act.name} (${act.type})` : "none yet (a replacement may be booting)"}. ` +
                `Retiring: ${retiring.join(", ")} — move your work${act ? ` to ${act.name}` : ""}, see their notice.` +
                retiring.map((n) => forwardsHint(n, act && act.name)).join(""),
            }
          : {}),
        machines: machines.map(presentMachine),
      };
    },
  },
  {
    name: "exec",
    description:
      "Run a shell command on a work machine as root (via the host) and return exitCode, stdout, stderr (each capped at " +
      "64 KiB, tail kept). With `workdir` it runs in /work/<workdir> (created as a push-ready git repo if missing) with that " +
      `folder's .hatchery-env sourced ($PORT_BASE..$PORT_MAX, COMPOSE_PROJECT_NAME) and the folder's Node version on PATH ` +
      `(.nvmrc / .node-version / package.json engines, pnpm/yarn via corepack) — use "${AGENT}". Good for short commands. ` +
      "Anything that keeps running (dev server, watcher, `docker compose up` without -d, a long build): background: true — " +
      "returns at once with pid and log file (`tail` it with exec, stop with `kill -- -<pid>`). Never `cmd &` in a normal " +
      "exec. On a retiring machine the result carries a notice.",
    inputSchema: {
      type: "object",
      properties: {
        machine: MACHINE,
        command: str("Shell command, e.g. \"pnpm install && pnpm test\"."),
        workdir: str(`Your folder under /work: "${AGENT}" (-> ${FOLDER}).`, { pattern: WORKDIR_RE.source }),
        timeout_sec: { type: "number", description: "Kill the command after this many seconds (default 600, max 3600).", minimum: 1 },
        background: {
          type: "boolean",
          description:
            "Start detached (setsid nohup, own process group, stdin /dev/null) and return at once with pid + log path " +
            `(${FOLDER}/.hatchery-logs/<log_name>.log with workdir).`,
        },
        log_name: str("background only: log file name (default bg-<timestamp>), e.g. \"dev\".", { pattern: WORKDIR_RE.source }),
      },
      required: ["machine", "command"],
      additionalProperties: false,
    },
    run: async (a) => {
      const r = await api("POST", `/machines/${encodeURIComponent(a.machine)}/exec`, {
        command: a.command,
        ...(a.workdir !== undefined ? { workdir: a.workdir } : {}),
        ...(a.timeout_sec !== undefined ? { timeout_sec: a.timeout_sec } : {}),
        ...(a.background !== undefined ? { background: a.background } : {}),
        ...(a.log_name !== undefined ? { log_name: a.log_name } : {}),
      });
      noteSeen(r);
      return r.notice ? { ...r, notice: personal(r.notice) + forwardsHint(a.machine, r.replacedBy) } : r;
    },
  },
  {
    name: "destroy",
    description:
      "Delete a work machine NOW (everything on it is gone). Normally do NOT call this: the machine is shared by all agents " +
      "and orchestrators of this drone, and the host deletes it by itself when it is idle at the end of a paid hour (Hetzner " +
      "bills every started hour, so deleting early saves nothing). Only the lead, when all work is done and fetched back, " +
      "or for a broken machine. Returns the final cost.",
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
    name: "resize",
    description:
      "Move the WHOLE drone (every agent and orchestrator) to another machine — a shared decision, and the only way to get a " +
      "different machine. Bigger: only when `list` shows upgradeSuggested (memory pressure — an OOM kill or memUsedPct >= 90 " +
      "for ~10 min — counts at once, CPU at its limit after 45 min) and the work is CPU/RAM-bound; otherwise refused (403) " +
      "unless override with a reason the lead/user agreed to. Without type (or the same type): a fresh machine of the same " +
      "size, only when the current one is broken (disk full, unreachable) — say so in reason. Creates the new machine (it becomes the drone's work " +
      "machine, NEW name and ssh alias); the old one keeps running as `retiring` until idle, nothing is copied — every agent " +
      "pushes its branch to the new machine's folder and continues there. If another agent already resized, you get that " +
      "machine (`reused: true`) instead of a third one. Path: cx53 (default) -> ccx43 -> ccx53 (use suggestedType from list).",
    inputSchema: {
      type: "object",
      properties: {
        machine: str("The machine to replace. Default: the active machine this session last saw in list/create."),
        type: str("New machine type from offers: the suggestedType from list (e.g. \"ccx43\"). Omit only to replace a broken machine by one of the same type."),
        reason: str("Why, e.g. \"load5 >= 8 for 50 min during cargo build\". Required: it affects every agent of the drone."),
        override: OVERRIDE,
      },
      required: ["reason"],
      additionalProperties: false,
    },
    run: async (a) => {
      const from = a.machine || lastSeen;
      if (!from) throw new Error("Call list first: resize replaces the active machine you saw there (or pass machine).");
      const r = await api("POST", `/machines/${encodeURIComponent(from)}/resize`, {
        ...(a.type !== undefined ? { type: a.type } : {}),
        reason: a.reason,
        agent: AGENT,
        ...(a.override !== undefined ? { override: a.override } : {}),
      });
      noteSeen(r);
      const hint = forwardsHint(from, r.machine && r.machine.name);
      return { ...r, ...(r.note ? { note: personal(r.note) + hint } : {}), machine: presentMachine(r.machine) };
    },
  },
  {
    name: "forward",
    description:
      "Reach a service on the work machine (dev server, preview, DB UI): a supervised `ssh -L 0.0.0.0:<port>:localhost:" +
      "<remote_port>` tunnel from this drone, reachable at http://<this drone's tailnet name>:<port> (machines are not in " +
      "the tailnet). action \"start\" {port?, machine?, remote_port?}: port defaults to the first free one of your folder's " +
      "range ($PORT_BASE from " + FOLDER + "/.hatchery-env), remote_port to port, machine to the active one; ports < 1024 " +
      "and ports already used in this drone are refused. The tunnel restarts if it drops, outlives this session and stops " +
      "when the machine retires or is gone. \"list\": forwards with URL. \"stop\" {port}. `urlIp` is the same with this " +
      "drone's tailnet IP: use it for the iOS simulator (iOS cannot resolve *.local names). Services on the machine are " +
      "reachable ONLY through forward (its firewall allows nothing but ssh from the host).",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["start", "list", "stop"] },
        port: { type: "integer", description: "Port in this drone (>= 1024). Prefer your range $PORT_BASE..$PORT_MAX.", minimum: 1024, maximum: 65535 },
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
      let msg = `Error (HTTP ${err.status}): ${err.message}`;
      if (err.status === 403) msg += "\nThis is a limit. Ask your lead or the user before retrying.";
      return textResult(msg, true);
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

let heartbeatTimer = null;

async function handle(msg) {
  const { id, method, params } = msg;
  const isRequest = id !== undefined && id !== null;
  const reply = (result) => isRequest && send({ jsonrpc: "2.0", id, result });
  const fail = (code, message) => isRequest && send({ jsonrpc: "2.0", id, error: { code, message } });

  switch (method) {
    case "initialize":
      if (!heartbeatTimer) {
        heartbeat();
        heartbeatTimer = setInterval(heartbeat, HEARTBEAT_MS);
        heartbeatTimer.unref();
      }
      return reply({
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: "hatchery-compute", version: VERSION },
        instructions:
          "This drone has ONE shared work machine for installs, builds, test suites and docker compose stacks, used by every " +
          `agent and orchestrator of the drone: edit code here, run the heavy part there, this session in ${FOLDER} ` +
          `(agent name "${AGENT}"), with its own ports ($PORT_BASE..$PORT_MAX) and compose project. Call list first. ` +
          "Don't create or resize without need (it affects everybody); reach services with forward. " +
          "See the hatchery-compute skill. Do not destroy the shared machine; push results back promptly.",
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
