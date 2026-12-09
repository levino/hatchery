/**
 * devices.ios: drones drive the iOS simulator VM (docs/devices.mdx).
 *
 * No VM key ever enters a drone. A drone with iOS enabled
 * (`hatchery devices enable <drone> ios`, stored in <socketDir>/<drone>.devices.json,
 * outside the drone's mount) gets <socketDir>/<drone>/devices.sock
 * (src/devices/socket.ts). Each call on it becomes ONE ssh call from this host
 * with the single host key:
 *
 *   ssh -i <manageKey> sim@<vm> run <drone> x<base64 arg>...
 *
 * The drone name comes from which socket was used, never from the request. On
 * the VM that key's forced command (devices/ios/hatchery-sim-shell) checks the
 * drone name and the subcommand, decodes the arguments and runs only
 * `hatchery-sim`. Arguments travel base64-encoded, so nothing the drone sends
 * is ever parsed by a shell on the VM.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

/** Drone/env names the VM accepts (same check in devices/ios/hatchery-sim-shell). */
export const DRONE_RE = /^[a-z0-9][a-z0-9._-]{0,99}$/;
const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9.:-]{0,252}$/;
const USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;

/** hatchery-sim subcommands a drone may run (same list in hatchery-sim-shell). */
export const SUBCOMMANDS = ["device", "boot", "open", "shot", "record", "shutdown", "status", "help"] as const;
export const MAX_ARGS = 32;
export const MAX_ARG_BYTES = 4096;

export interface IosDeviceConfig {
  enabled: boolean;
  host: string;
  port: number;
  user: string;
  /** Private host key for the VM (host side, never in a drone). */
  manageKey: string;
  /** Calls one drone may have running at once; more get HTTP 429. */
  maxConcurrent: number;
  /** A call running longer is killed (boot may wait 15 min for a free slot). */
  callTimeoutSec: number;
  /** How often the host asks the VM to shut down idle simulators. */
  reapIntervalSec: number;
}

export interface DevicesConfig {
  ios: IosDeviceConfig | null;
}

function fail(msg: string): never {
  throw new Error(`config.json devices: ${msg}`);
}

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** `_devices` in the socket dir root: host-only, never inside a drone's mount. */
export function devicesDir(socketDir: string): string {
  return join(socketDir, "_devices");
}

/**
 * The "devices" block of config.json. `ios` is null when absent; a present
 * block without `"enabled": true` is off. Keys of the old per-drone-key design
 * (`hostAlias`, `syncIntervalSec`) are ignored.
 */
export function loadDevicesConfig(raw: unknown, socketDir: string): DevicesConfig {
  if (raw === undefined || raw === null) return { ios: null };
  if (!isObj(raw)) fail("must be an object");
  const r = raw.ios;
  if (r === undefined || r === null) return { ios: null };
  if (!isObj(r)) fail("ios must be an object");
  const s = (k: string, def: string, re: RegExp): string => {
    const v = r[k] ?? def;
    if (typeof v !== "string" || !re.test(v)) fail(`ios.${k} is invalid (${JSON.stringify(v)})`);
    return v;
  };
  const n = (k: string, def: number, min: number, max: number): number => {
    const v = r[k] ?? def;
    if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) fail(`ios.${k} must be an integer ${min}-${max}`);
    return v;
  };
  const enabled = r.enabled === true;
  if (enabled && typeof r.host !== "string") fail("ios.host is required");
  const mk = r.manageKey ?? join(devicesDir(socketDir), "ios_manage_ed25519");
  if (typeof mk !== "string" || !mk) fail("ios.manageKey must be a path");
  return {
    ios: {
      enabled,
      host: s("host", "", enabled ? HOST_RE : /^.*$/),
      port: n("port", 22, 1, 65535),
      user: s("user", "sim", USER_RE),
      manageKey: isAbsolute(mk) ? mk : resolve(socketDir, mk),
      maxConcurrent: n("maxConcurrent", 4, 1, 64),
      callTimeoutSec: n("callTimeoutSec", 1800, 10, 4 * 3600),
      reapIntervalSec: n("reapIntervalSec", 600, 30, 86_400),
    },
  };
}

// --- per-drone opt-in ------------------------------------------------------

export type DeviceKind = "ios";
export const DEVICE_KINDS: readonly DeviceKind[] = ["ios"];

export function parseDeviceKind(v: string): DeviceKind {
  if ((DEVICE_KINDS as readonly string[]).includes(v)) return v as DeviceKind;
  throw new Error(`unknown device '${v}' (known: ${DEVICE_KINDS.join(", ")})`);
}

/** Next to <drone>.repos.json / .claude-auth: outside the drone's mount, so it cannot enable itself. */
export function droneDevicesPath(socketDir: string, drone: string): string {
  if (!DRONE_RE.test(drone)) throw new Error(`invalid drone name ${JSON.stringify(drone)}`);
  return join(socketDir, `${drone}.devices.json`);
}

/** Enabled devices of a drone; nothing (not an error) when the file is missing or broken. */
export function readDroneDevices(socketDir: string, drone: string): DeviceKind[] {
  if (!DRONE_RE.test(drone)) return [];
  try {
    const v = JSON.parse(readFileSync(droneDevicesPath(socketDir, drone), "utf8"));
    if (!isObj(v)) return [];
    return DEVICE_KINDS.filter((k) => v[k] === true);
  } catch {
    return [];
  }
}

export function isDeviceEnabled(socketDir: string, drone: string, kind: DeviceKind): boolean {
  return readDroneDevices(socketDir, drone).includes(kind);
}

/** Writes the drone's set; an empty set removes the file. Returns the new set. */
export function setDroneDevice(socketDir: string, drone: string, kind: DeviceKind, on: boolean): DeviceKind[] {
  const path = droneDevicesPath(socketDir, drone);
  const cur = new Set(readDroneDevices(socketDir, drone));
  if (on) cur.add(kind);
  else cur.delete(kind);
  const next = DEVICE_KINDS.filter((k) => cur.has(k));
  if (next.length === 0) {
    rmSync(path, { force: true });
  } else {
    const tmp = `${path}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(Object.fromEntries(next.map((k) => [k, true]))) + "\n", { mode: 0o644 });
    renameSync(tmp, path);
  }
  return next;
}

/** Every drone with at least one device enabled (from the state files). */
export function listDroneDevices(socketDir: string): { drone: string; devices: DeviceKind[] }[] {
  let names: string[];
  try {
    names = readdirSync(socketDir);
  } catch {
    return [];
  }
  return names
    .filter((f) => f.endsWith(".devices.json"))
    .map((f) => f.slice(0, -".devices.json".length))
    .filter((d) => DRONE_RE.test(d))
    .sort()
    .map((drone) => ({ drone, devices: readDroneDevices(socketDir, drone) }))
    .filter((e) => e.devices.length > 0);
}

/**
 * The per-drone key design (until 1.16) left <socketDir>/<drone>/devices/
 * (private VM key, ssh_config, known_hosts) in every drone's mount. Removed at
 * every service start; returns the drones it cleaned.
 */
export function removeLegacyDeviceDirs(socketDir: string): string[] {
  const cleaned: string[] = [];
  let names: string[];
  try {
    names = readdirSync(socketDir);
  } catch {
    return cleaned;
  }
  for (const name of names) {
    if (!DRONE_RE.test(name)) continue; // _devices, _compute, files
    const dir = join(socketDir, name, "devices");
    try {
      if (!lstatSync(join(socketDir, name)).isDirectory()) continue;
      const st = lstatSync(dir);
      if (st.isSymbolicLink()) rmSync(dir, { force: true });
      else if (st.isDirectory()) rmSync(dir, { recursive: true, force: true });
      else continue;
      cleaned.push(name);
    } catch {}
  }
  return cleaned;
}

// --- calls to the VM -------------------------------------------------------

/** Why a drone's request is refused before anything runs (HTTP 400). */
export class BadCall extends Error {}

/** Checks a drone's argv; returns it unchanged or throws BadCall. */
export function validateArgs(args: unknown): string[] {
  if (!Array.isArray(args) || args.length === 0) throw new BadCall("no subcommand (try: hatchery-sim help)");
  if (args.length > MAX_ARGS) throw new BadCall(`at most ${MAX_ARGS} arguments`);
  for (const a of args) {
    if (typeof a !== "string") throw new BadCall("arguments must be strings");
    if (a.includes("\0")) throw new BadCall("arguments must not contain NUL");
    if (Buffer.byteLength(a) > MAX_ARG_BYTES) throw new BadCall(`an argument is longer than ${MAX_ARG_BYTES} bytes`);
  }
  if (!(SUBCOMMANDS as readonly string[]).includes(args[0])) {
    throw new BadCall(`unknown subcommand ${JSON.stringify(args[0])} (allowed: ${SUBCOMMANDS.join(", ")})`);
  }
  return args as string[];
}

/** One word per argument, only [A-Za-z0-9+/=] after the "x": safe to split on spaces on the VM. */
export function encodeArg(a: string): string {
  return "x" + Buffer.from(a, "utf8").toString("base64");
}

/** The remote command line (becomes SSH_ORIGINAL_COMMAND on the VM). */
export function remoteCommand(drone: string, args: string[]): string[] {
  if (!DRONE_RE.test(drone)) throw new BadCall(`invalid drone name ${JSON.stringify(drone)}`);
  return ["run", drone, ...args.map(encodeArg)];
}

export function sshArgs(cfg: IosDeviceConfig, knownHosts: string, remote: string[]): string[] {
  return [
    "-i", cfg.manageKey,
    "-p", String(cfg.port),
    "-T",
    "-o", "IdentitiesOnly=yes",
    "-o", "BatchMode=yes",
    "-o", "ConnectTimeout=10",
    "-o", "ServerAliveInterval=15",
    "-o", "ServerAliveCountMax=4",
    "-o", "StrictHostKeyChecking=accept-new",
    "-o", "HashKnownHosts=no",
    "-o", `UserKnownHostsFile=${knownHosts}`,
    "-o", "LogLevel=ERROR",
    "-l", cfg.user,
    "--", cfg.host, ...remote,
  ];
}

/** Starts the ssh process for one call; injectable for tests. */
export type Runner = (cmd: string, args: string[]) => ChildProcess;
const defaultRunner: Runner = (cmd, args) => spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });

export interface IosSimOptions {
  cfg: IosDeviceConfig;
  socketDir: string;
  sshBin?: string;
  runner?: Runner;
  log?: (msg: string) => void;
}

/** The host's single connection point to the VM. */
export class IosSim {
  readonly cfg: IosDeviceConfig;
  private readonly socketDir: string;
  private readonly sshBin: string;
  private readonly runner: Runner;
  readonly log: (msg: string) => void;
  private timer: NodeJS.Timeout | null = null;
  private lastReapError = "";

  constructor(o: IosSimOptions) {
    this.cfg = o.cfg;
    this.socketDir = o.socketDir;
    this.sshBin = o.sshBin ?? "ssh";
    this.runner = o.runner ?? defaultRunner;
    this.log = o.log ?? ((m) => console.log(`[devices.ios] ${m}`));
  }

  knownHostsPath(): string {
    return join(devicesDir(this.socketDir), "known_hosts");
  }

  /** Problems that make every call fail; null if a call can be tried. */
  unavailable(): string | null {
    if (!existsSync(this.cfg.manageKey)) return `the host key ${this.cfg.manageKey} is missing (see docs/devices.mdx, one-time setup)`;
    return null;
  }

  /** Starts `ssh ... run <drone> <args>`; the caller wires stdin/stdout/stderr and the exit. */
  start(drone: string, args: string[]): ChildProcess {
    mkdirSync(devicesDir(this.socketDir), { recursive: true, mode: 0o700 });
    return this.runner(this.sshBin, sshArgs(this.cfg, this.knownHostsPath(), remoteCommand(drone, args)));
  }

  /** `hatchery-sim reap` on the VM (the VM's own launchd job is the other half). */
  reap(): Promise<{ code: number; out: string }> {
    return new Promise((res) => {
      if (this.unavailable()) return res({ code: 255, out: this.unavailable()! });
      let child: ChildProcess;
      try {
        mkdirSync(devicesDir(this.socketDir), { recursive: true, mode: 0o700 });
        child = this.runner(this.sshBin, sshArgs(this.cfg, this.knownHostsPath(), ["reap"]));
      } catch (err) {
        return res({ code: 255, out: err instanceof Error ? err.message : String(err) });
      }
      let out = "";
      const t = setTimeout(() => child.kill("SIGKILL"), 120_000);
      child.stdin?.end();
      child.stdout?.on("data", (d) => (out += d));
      child.stderr?.on("data", (d) => (out += d));
      child.on("error", (err) => {
        clearTimeout(t);
        res({ code: 255, out: err.message });
      });
      child.on("close", (code) => {
        clearTimeout(t);
        res({ code: code ?? 255, out });
      });
    });
  }

  startTimer(): void {
    if (this.timer) return;
    const tick = async () => {
      const r = await this.reap();
      const problem = r.code === 0 ? "" : `exit ${r.code}: ${r.out.trim().slice(0, 300)}`;
      // Log once per distinct problem, not every 10 minutes.
      if (problem && problem !== this.lastReapError) this.log(`reap on the VM failed (${problem}); retrying every ${Math.round(this.cfg.reapIntervalSec / 60)} min`);
      else if (!problem && r.out.trim()) this.log(`reap: ${r.out.trim().replace(/\n/g, "; ")}`);
      this.lastReapError = problem;
    };
    this.timer = setInterval(() => void tick(), this.cfg.reapIntervalSec * 1000);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
