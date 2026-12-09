/**
 * devices.ios: drones and envs get ssh to the macOS VM (docs/devices.mdx).
 *
 * No long-lived VM key ever enters a drone. A drone with iOS enabled
 * (`hatchery devices enable <drone> ios`, stored in <socketDir>/<drone>.devices.json,
 * outside the drone's mount) gets <socketDir>/<drone>/devices.sock
 * (src/devices/socket.ts) with two things on it:
 *
 *   - a short-lived SSH user certificate for an ephemeral key the drone made
 *     itself (principal `sim`, key id = the drone name taken from the socket,
 *     never from the request), signed by the host's CA <socketDir>/_devices/ios_ca;
 *   - a TCP pipe to the VM's sshd (the drone's ProxyCommand).
 *
 * The VM's sshd trusts the CA for principal `sim` only (devices/ios/install.sh).
 * Disabling a drone removes its socket (open pipes are cut) and stops
 * issuance; certificates already issued expire within certValidityMin.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

/** Drone/env names (also the certificate key id). */
export const DRONE_RE = /^[a-z0-9][a-z0-9._-]{0,99}$/;
const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9.:-]{0,252}$/;
const USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;

export interface IosDeviceConfig {
  enabled: boolean;
  /** The VM's sshd, reached from this host (the drone only gets a pipe to it). */
  host: string;
  port: number;
  /** VM user = the only principal in the certificates. */
  user: string;
  /** CA private key (host side, never in a drone); created at service start if missing. */
  caKey: string;
  /** Lifetime of a certificate; the drone's helper renews it on use. */
  certValidityMin: number;
  /** Open ssh connections (pipes) one drone may have at once; more get HTTP 429. */
  maxConnections: number;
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
 * block without `"enabled": true` is off. Keys of earlier designs (`hostAlias`,
 * `syncIntervalSec`, `manageKey`, `maxConcurrent`, `callTimeoutSec`,
 * `reapIntervalSec`) are ignored.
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
  const ca = r.caKey ?? join(devicesDir(socketDir), "ios_ca");
  if (typeof ca !== "string" || !ca) fail("ios.caKey must be a path");
  return {
    ios: {
      enabled,
      host: s("host", "", enabled ? HOST_RE : /^.*$/),
      port: n("port", 22, 1, 65535),
      user: s("user", "sim", USER_RE),
      caKey: isAbsolute(ca) ? ca : resolve(socketDir, ca),
      certValidityMin: n("certValidityMin", 60, 5, 24 * 60),
      maxConnections: n("maxConnections", 8, 1, 64),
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

// --- the certificate authority ---------------------------------------------

/** Why a drone's request is refused (HTTP 400). */
export class BadRequest extends Error {}

const ED25519_BLOB_LEN = 4 + 11 + 4 + 32;

/**
 * Checks an OpenSSH ed25519 public key line ("ssh-ed25519 AAAA… [comment]");
 * returns "ssh-ed25519 <base64>" (comment dropped) and its SHA256 fingerprint.
 */
export function parsePublicKey(line: unknown): { key: string; fingerprint: string } {
  if (typeof line !== "string" || line.length > 400) throw new BadRequest("publicKey must be one ssh-ed25519 public key line");
  const m = /^ssh-ed25519 ([A-Za-z0-9+/]+={0,2})(?: [\x20-\x7e]*)?\n?$/.exec(line);
  if (!m) throw new BadRequest("publicKey must be one ssh-ed25519 public key line (other key types are not signed)");
  const blob = Buffer.from(m[1], "base64");
  const type = "ssh-ed25519";
  if (
    blob.length !== ED25519_BLOB_LEN ||
    blob.readUInt32BE(0) !== type.length ||
    blob.subarray(4, 4 + type.length).toString("latin1") !== type ||
    blob.readUInt32BE(4 + type.length) !== 32
  ) {
    throw new BadRequest("publicKey is not a valid ssh-ed25519 key");
  }
  const fingerprint = "SHA256:" + createHash("sha256").update(blob).digest("base64").replace(/=+$/, "");
  return { key: `ssh-ed25519 ${m[1]}`, fingerprint };
}

export interface IssuedCert {
  drone: string;
  /** VM user = principal */
  user: string;
  keyId: string;
  serial: string;
  fingerprint: string;
  validAfter: string;
  validBefore: string;
  /** The "-cert.pub" line, for CertificateFile. */
  certificate: string;
  /** By convention every drone works only here on the VM. */
  workDir: string;
}

function run(cmd: string, args: string[], timeoutMs = 15_000): Promise<{ code: number; out: string; err: string }> {
  return new Promise((res) => {
    execFile(cmd, args, { timeout: timeoutMs }, (error, stdout, stderr) => {
      const code = error ? (typeof (error as { code?: unknown }).code === "number" ? ((error as { code: number }).code) : 255) : 0;
      res({ code, out: String(stdout), err: String(stderr) || (error && code === 255 ? error.message : "") });
    });
  });
}

export interface IosCaOptions {
  cfg: IosDeviceConfig;
  socketDir: string;
  sshKeygen?: string;
  log?: (msg: string) => void;
  now?: () => number;
}

/** The host's CA for the VM: creates itself, signs drone keys. */
export class IosCa {
  readonly cfg: IosDeviceConfig;
  private readonly socketDir: string;
  private readonly keygen: string;
  readonly log: (msg: string) => void;
  private readonly now: () => number;
  private lastSerial = 0n;

  constructor(o: IosCaOptions) {
    this.cfg = o.cfg;
    this.socketDir = o.socketDir;
    this.keygen = o.sshKeygen ?? "ssh-keygen";
    this.log = o.log ?? ((m) => console.log(`[devices.ios] ${m}`));
    this.now = o.now ?? Date.now;
  }

  get publicKeyPath(): string {
    return `${this.cfg.caKey}.pub`;
  }

  /** The CA public key line (for the VM's TrustedUserCAKeys); null if there is none yet. */
  publicKey(): string | null {
    try {
      return readFileSync(this.publicKeyPath, "utf8").trim();
    } catch {
      return null;
    }
  }

  /** Creates the CA key pair if missing. Returns a problem, or null when the CA is usable. */
  async ensure(): Promise<string | null> {
    if (existsSync(this.cfg.caKey) && existsSync(this.publicKeyPath)) return null;
    if (existsSync(this.cfg.caKey) !== existsSync(this.publicKeyPath)) {
      return `half a CA: ${this.cfg.caKey} and ${this.publicKeyPath} must both exist (restore or delete both)`;
    }
    mkdirSync(join(this.cfg.caKey, ".."), { recursive: true, mode: 0o700 });
    const r = await run(this.keygen, ["-q", "-t", "ed25519", "-N", "", "-C", "hatchery-ios-ca", "-f", this.cfg.caKey]);
    if (r.code !== 0) return `could not create the CA ${this.cfg.caKey}: ${(r.err || r.out).trim()}`;
    this.log(`created the CA ${this.cfg.caKey}; install ${this.publicKeyPath} on the VM (docs/devices.mdx)`);
    return null;
  }

  /** Problems that make issuance fail; null if it can be tried. */
  unavailable(): string | null {
    if (!existsSync(this.cfg.caKey)) return `the CA ${this.cfg.caKey} is missing (it is created at service start)`;
    return null;
  }

  private nextSerial(): bigint {
    const t = BigInt(this.now());
    this.lastSerial = t > this.lastSerial ? t : this.lastSerial + 1n;
    return this.lastSerial;
  }

  /**
   * Signs `publicKey` for principal cfg.user with key id = drone. Only pty and
   * port forwarding are permitted (no agent or X11 forwarding). Valid from 5
   * min ago (clock skew) for certValidityMin minutes. Logged.
   */
  async sign(drone: string, publicKey: unknown): Promise<IssuedCert> {
    if (!DRONE_RE.test(drone)) throw new BadRequest(`invalid drone name ${JSON.stringify(drone)}`);
    const { key, fingerprint } = parsePublicKey(publicKey);
    const problem = this.unavailable();
    if (problem) throw new Error(problem);
    const tmpRoot = join(devicesDir(this.socketDir), "tmp");
    mkdirSync(tmpRoot, { recursive: true, mode: 0o700 });
    const tmp = mkdtempSync(join(tmpRoot, "sign-"));
    try {
      const pub = join(tmp, "key.pub");
      writeFileSync(pub, `${key} ${drone}\n`, { mode: 0o600 });
      const serial = this.nextSerial();
      const now = this.now();
      const from = new Date(now - 5 * 60_000);
      const to = new Date(now + this.cfg.certValidityMin * 60_000);
      const r = await run(this.keygen, [
        "-q",
        "-s", this.cfg.caKey,
        "-I", drone,
        "-n", this.cfg.user,
        "-z", serial.toString(),
        // relative to ssh-keygen's clock (= this host's); 5 min back for clock skew on the VM
        "-V", `-5m:+${this.cfg.certValidityMin}m`,
        "-O", "clear",
        "-O", "permit-pty",
        "-O", "permit-port-forwarding",
        pub,
      ]);
      if (r.code !== 0) throw new Error(`ssh-keygen -s failed: ${(r.err || r.out).trim()}`);
      const certificate = readFileSync(join(tmp, "key-cert.pub"), "utf8").trim();
      const out: IssuedCert = {
        drone,
        user: this.cfg.user,
        keyId: drone,
        serial: serial.toString(),
        fingerprint,
        validAfter: from.toISOString(),
        validBefore: to.toISOString(),
        certificate,
        workDir: `/Users/${this.cfg.user}/work/${drone}`,
      };
      this.log(`certificate for ${drone}: serial ${out.serial}, key ${fingerprint}, principal ${this.cfg.user}, valid until ${out.validBefore}`);
      return out;
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
}
