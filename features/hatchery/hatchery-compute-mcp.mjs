#!/usr/bin/env node
// hatchery-compute-mcp — stdio MCP server inside a hatchery drone.
//
// Lets the Claude Code session rent disposable worker machines through the
// per-drone socket /var/run/hatchery-sockets/compute.sock (served by the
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

const VERSION = "1.11.0";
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
    howToUse:
      `Run commands with \`ssh ${alias} '<cmd>'\` (or the exec tool). Docker: \`DOCKER_HOST=ssh://${alias} docker ...\`. ` +
      `Push code: \`git push ${alias}:/work HEAD:main\` (updates the checkout in /work). ` +
      `Fetch results back: \`git fetch ${alias}:/work <branch>\`. Destroy the machine as soon as you are done.`,
  };
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

const str = (description, extra = {}) => ({ type: "string", description, ...extra });
const MACHINE = str("Machine name as returned by create/list (e.g. \"hc-mydrone-ab12\").");

const TOOLS = [
  {
    name: "host_status",
    description:
      "Load and free capacity of the hatchery host this drone runs on (load average, cores, free RAM/disk, running drones), " +
      "plus live worker machines and today's compute spend/budget. Check this before heavy work: if the host is busy, " +
      "or a build/test run would take more than a few minutes, rent a worker machine instead of running it locally.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    run: () => api("GET", "/host_status"),
  },
  {
    name: "offers",
    description:
      "Machine types you may rent right now (only those within the configured limits): cores, RAM, disk, EUR per started hour, " +
      "architecture. Also returns the limits. Pick the smallest type that fits the job.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    run: () => api("GET", "/offers"),
  },
  {
    name: "create",
    description:
      "Rent a disposable worker machine (root SSH, Docker preinstalled, empty git repo at /work that accepts pushes). " +
      "Blocks until the machine is ready (can take 1-3 minutes). Afterwards `ssh <sshAlias>` and `DOCKER_HOST=ssh://<sshAlias>` work " +
      "from this drone. Get code onto it with `git push <sshAlias>:/work HEAD:main` (updates the checkout in /work) and results " +
      "back with `git fetch <sshAlias>:/work <branch>`. Costs money per started hour: destroy it as soon as you are done.",
    inputSchema: {
      type: "object",
      properties: {
        type: str("Machine type from the offers tool, e.g. \"ccx23\"."),
        reason: str("Concrete reason, e.g. \"run e2e suite of PR #42 with postgres via docker compose\". Logged and shown to the user."),
        max_hours: {
          type: "number",
          description: "Hard lifetime in hours; the machine is deleted after that. Default from the host config. Keep it short.",
          minimum: 0.1,
        },
        agent: str("Your agent/sub-agent name, for attribution (e.g. \"lead\", \"tester-1\")."),
      },
      required: ["type", "reason"],
      additionalProperties: false,
    },
    run: async (a) => {
      const body = { type: a.type, reason: a.reason };
      for (const k of ["max_hours", "agent"]) if (a[k] !== undefined) body[k] = a[k];
      const r = await api("POST", "/machines", body);
      return { ...r, machine: presentMachine(r.machine) };
    },
  },
  {
    name: "list",
    description:
      "This drone's live worker machines with type, IP, expiry, reason and cost so far (EUR). Also refreshes the local SSH " +
      "config so `ssh <sshAlias>` works for each, and forgets machines that are gone. Use it to check for forgotten machines.",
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
      "Run a shell command on a worker machine as root (via the host) and return exitCode, stdout, stderr (each capped at 64 KiB, " +
      "tail kept). Good for short commands; for long or interactive work prefer `ssh <sshAlias>` from Bash.",
    inputSchema: {
      type: "object",
      properties: {
        machine: MACHINE,
        command: str("Shell command, e.g. \"cd /work && npm ci && npm test\"."),
        timeout_sec: { type: "number", description: "Kill the command after this many seconds.", minimum: 1 },
      },
      required: ["machine", "command"],
      additionalProperties: false,
    },
    run: (a) =>
      api("POST", `/machines/${encodeURIComponent(a.machine)}/exec`, {
        command: a.command,
        ...(a.timeout_sec !== undefined ? { timeout_sec: a.timeout_sec } : {}),
      }),
  },
  {
    name: "destroy",
    description:
      "Delete a worker machine now (billing stops; everything on it is gone — fetch results first). Always call this as soon as " +
      "the work is done; do not rely on the automatic expiry. Returns the final cost.",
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
      "Replace a machine with one of another type (e.g. after OOM or when it is far too slow). Creates the new machine, carries " +
      "/work over via git (uncommitted changes land on a hatchery/resize-<ts> branch), then deletes the old one. Returns the new " +
      "machine — it has a NEW name and ssh alias.",
    inputSchema: {
      type: "object",
      properties: {
        machine: MACHINE,
        type: str("New machine type from offers."),
        reason: str("Why the resize, e.g. \"jest OOM-killed on 8 GB\"."),
      },
      required: ["machine", "type"],
      additionalProperties: false,
    },
    run: async (a) => {
      const r = await api("POST", `/machines/${encodeURIComponent(a.machine)}/resize`, {
        type: a.type,
        ...(a.reason !== undefined ? { reason: a.reason } : {}),
      });
      if (r.machine && r.machine.name !== a.machine) forgetMachine(a.machine);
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
          "Rent disposable worker machines for heavy builds, test suites and docker compose stacks. " +
          "See the hatchery-compute skill. Always destroy machines when done.",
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
