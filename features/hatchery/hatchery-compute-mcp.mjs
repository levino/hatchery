#!/usr/bin/env node
// hatchery-compute-mcp — stdio MCP server inside a hatchery drone.
//
// Gives the Claude Code session the drone's shared work machine (one per drone,
// every agent in its own /work/<agent>) through the per-drone socket /var/run/hatchery-sockets/compute.sock (served by the
// creds-service on the host, which holds every real credential and enforces
// every limit). This shim only translates MCP tool calls into HTTP requests on
// that socket, and keeps the per-machine SSH keys + ssh config in ~/.ssh.
//
// Zero dependencies, Node >= 20. See docs/compute.mdx.

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const VERSION = "1.13.0";
const PROTOCOL_VERSION = "2025-06-18";
const SOCKET = process.env.HATCHERY_COMPUTE_SOCKET || "/var/run/hatchery-sockets/compute.sock";
const HEARTBEAT_MS = Number(process.env.HATCHERY_COMPUTE_HEARTBEAT_MS) || 60_000;
const RUN_ID = randomUUID();

if (process.argv.includes("--version")) {
  console.log(`hatchery-compute-mcp ${VERSION}`);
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
          "X-Hatchery-Run": RUN_ID,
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
    `\`ssh ${alias} 'cd /work/<agent> && git clone https://github.com/<org>/<repo>'\`, later \`git push\` the same way. ` +
    `Credentials exist only while that ssh connection is open (revoked afterwards); only the project's repos are allowed.`
  );
}

/** Store the key, strip it from what the model sees, and tell it how to connect. */
function presentMachine(m) {
  if (!m || typeof m !== "object") return m;
  const { privateKey, ...rest } = m;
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
    howToUse:
      `Shared work machine of this drone: work only in your own folder /work/<agent>. ` +
      `Once: \`ssh ${alias} hatchery-workdir <agent>\`. Push code: \`git push ${alias}:/work/<agent> HEAD:main\` ` +
      `(updates the checkout there), then install/build/test there: \`ssh ${alias} 'cd /work/<agent> && pnpm install && pnpm test'\` ` +
      `(or exec with workdir). Docker: \`DOCKER_HOST=ssh://${alias} docker ...\`. ` +
      `Fetch results back promptly: \`git fetch ${alias}:/work/<agent> <branch>\` — the machine is deleted when idle at the end ` +
      `of a paid hour. Do not destroy it yourself.`,
  };
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

const str = (description, extra = {}) => ({ type: "string", description, ...extra });
const MACHINE = str("Machine name as returned by create/list (e.g. \"hc-mydrone-ab12\").");
const AGENT_DIR = "/work/<agent> (your own folder, e.g. /work/lead, /work/tester-1)";

const TOOLS = [
  {
    name: "host_status",
    description:
      "Load of the hatchery host this drone runs on (load average, cores, free RAM/disk, running drones), today's compute " +
      "spend/budget, and this drone's work machines with their load (load1/5/15, loadAvg60m, atLimitMinutes, memUsedPct), " +
      "paid hour (paidUntil, minutesLeftInPaidHour), idleMinutes, agents using them and upgradeSuggested.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    run: () => api("GET", "/host_status"),
  },
  {
    name: "offers",
    description:
      "Machine types you may rent (only those within the configured limits): cores, RAM, disk, EUR per started hour, " +
      "architecture, shared/dedicated vCPU. Also returns the limits. Upgrade path: cx43 (default) -> cx53 -> ccx33/ccx43 " +
      "(dedicated, only if shared CPU is too slow).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    run: () => api("GET", "/offers"),
  },
  {
    name: "create",
    description:
      "Get this drone's shared work machine (root SSH, Docker, git). If the drone already has one, it is returned " +
      "(`reused: true`) — call `list` first, usually it exists. Otherwise one is created (default type from the host config, " +
      "normally cx43) and the call blocks until it is ready (1-3 minutes). Every agent works in " + AGENT_DIR + ": " +
      "`ssh <sshAlias> hatchery-workdir <agent>` once, then `git push <sshAlias>:/work/<agent> HEAD:main` and run installs/" +
      "builds/tests there. Do not destroy it: the host deletes it when it is idle at the end of a paid hour.",
    inputSchema: {
      type: "object",
      properties: {
        reason: str("Concrete reason, e.g. \"build + e2e suite of PR #42 with postgres via docker compose\". Logged and shown to the user."),
        type: str("Machine type from offers. Omit for the default. Only used when a new machine is created."),
        agent: str("Your agent/sub-agent name, also your folder /work/<agent> (e.g. \"lead\", \"tester-1\")."),
        max_hours: {
          type: "number",
          description: "Hard lifetime in hours for a NEW machine (default from the host config). Ignored when the machine is reused.",
          minimum: 0.1,
        },
        force_new: {
          type: "boolean",
          description:
            "Create a new machine even though the drone has one; the old one retires (no longer handed out, deleted when idle). " +
            "Rarely needed — to switch type use resize.",
        },
      },
      required: ["reason"],
      additionalProperties: false,
    },
    run: async (a) => {
      const body = { reason: a.reason };
      for (const k of ["type", "max_hours", "agent", "force_new"]) if (a[k] !== undefined) body[k] = a[k];
      const r = await api("POST", "/machines", body);
      return { ...r, machine: presentMachine(r.machine) };
    },
  },
  {
    name: "list",
    description:
      "This drone's work machines (the active one first, then `retiring` ones) with type, IP, expiry, cost so far, load " +
      "(load1/5/15, loadAvg60m, atLimitMinutes, memUsedPct), paidUntil/minutesLeftInPaidHour, idleMinutes, agents using it, " +
      "folders in /work and upgradeSuggested (+ upgradeReason, suggestedType). Also refreshes the local SSH config so " +
      "`ssh <sshAlias>` works for each, and forgets machines that are gone. Call this first.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    run: async () => {
      const r = await api("GET", "/machines");
      const machines = Array.isArray(r.machines) ? r.machines : [];
      const live = new Set(machines.map((m) => m && m.name));
      for (const n of knownMachines()) if (!live.has(n)) forgetMachine(n);
      return { ...r, machines: machines.map(presentMachine) };
    },
  },
  {
    name: "exec",
    description:
      "Run a shell command on a work machine as root (via the host) and return exitCode, stdout, stderr (each capped at " +
      "64 KiB, tail kept). With `workdir` it runs in /work/<workdir> (created as a push-ready git repo if missing) — use your " +
      "agent name. Good for short commands; for long or streaming output prefer `ssh <sshAlias>` from Bash.",
    inputSchema: {
      type: "object",
      properties: {
        machine: MACHINE,
        command: str("Shell command, e.g. \"pnpm install && pnpm test\"."),
        workdir: str("Your folder under /work, normally your agent name (e.g. \"lead\" -> /work/lead).", {
          pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$",
        }),
        timeout_sec: { type: "number", description: "Kill the command after this many seconds (default 600, max 3600).", minimum: 1 },
      },
      required: ["machine", "command"],
      additionalProperties: false,
    },
    run: (a) =>
      api("POST", `/machines/${encodeURIComponent(a.machine)}/exec`, {
        command: a.command,
        ...(a.workdir !== undefined ? { workdir: a.workdir } : {}),
        ...(a.timeout_sec !== undefined ? { timeout_sec: a.timeout_sec } : {}),
      }),
  },
  {
    name: "destroy",
    description:
      "Delete a work machine NOW (everything on it is gone). Normally do NOT call this: the machine is shared by all agents " +
      "of this drone, and the host deletes it by itself when it is idle at the end of a paid hour (Hetzner bills every " +
      "started hour, so deleting early saves nothing). Only the lead, when all work is done and fetched back, or for a " +
      "broken machine. Returns the final cost.",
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
      "Move the drone to a bigger machine when `list` shows upgradeSuggested (load at its limit for a long time, or OOM " +
      "kills) and your work is CPU/RAM-bound. Creates the new machine (it becomes the drone's work machine, NEW name and ssh " +
      "alias); the old one keeps running as `retiring` until idle, nothing is copied — every agent pushes its branch to the " +
      "new machine's /work/<agent> and continues there. Path: cx43 -> cx53 -> ccx33/ccx43 (dedicated vCPU only if shared " +
      "CPU is too slow).",
    inputSchema: {
      type: "object",
      properties: {
        machine: MACHINE,
        type: str("New machine type from offers, e.g. \"cx53\" (or the suggestedType from list)."),
        reason: str("Why, e.g. \"load5 >= 8 for 50 min during cargo build\"."),
      },
      required: ["machine", "type"],
      additionalProperties: false,
    },
    run: async (a) => {
      const r = await api("POST", `/machines/${encodeURIComponent(a.machine)}/resize`, {
        type: a.type,
        ...(a.reason !== undefined ? { reason: a.reason } : {}),
      });
      return { ...r, machine: presentMachine(r.machine) };
    },
  },
];

function textResult(obj, isError = false) {
  const text = typeof obj === "string" ? obj : JSON.stringify(obj, null, 2);
  return { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) };
}

async function callTool(name, args) {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) return textResult(`Unknown tool: ${name}`, true);
  if (!fs.existsSync(SOCKET)) return textResult(NOT_ENABLED, true);
  args = args && typeof args === "object" ? args : {};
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
          "This drone has one shared work machine for installs, builds, test suites and docker compose stacks: " +
          "edit code here, run the heavy part there, each agent in /work/<agent>. Call list first. " +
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
