/**
 * devices.ios: drones reach the iOS simulator VM (docs/devices.mdx).
 *
 * Per drone, the creds-service keeps a keypair in
 *   <socketDir>/<drone>/devices/ios_ed25519   (owner = owner of <socketDir>/<drone>, 0600)
 *   <socketDir>/<drone>/devices/ssh_config    (Host <alias>, read by the drone's ssh)
 *   <socketDir>/<drone>/devices/known_hosts   (the VM's host key, once known)
 * which the drone sees under /var/run/hatchery-sockets/devices/. The public keys
 * of all existing drones go into the VM's ~sim/.ssh/authorized_keys with a
 * forced command, through ONE management key that may only run
 * `hatchery-sim-keys` there (devices/ios/hatchery-sim-keys). Each sync sends
 * the complete list, so it is idempotent and removal is just "not in the list
 * any more". The VM being offline is fine: the next event or the periodic sync
 * (every syncIntervalSec, default 10 min) catches up.
 */
import { execFile } from "node:child_process";
import { chmodSync, chownSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync, renameSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

/** Where the drone sees its socket dir. */
export const DRONE_SOCKET_DIR = "/var/run/hatchery-sockets";
export const KEY_NAME = "ios_ed25519";
/** uid/gid of the drone user when the drone's socket dir belongs to root. */
export const FALLBACK_UID = 1000;

const DRONE_RE = /^[a-z0-9][a-z0-9._-]{0,99}$/;
const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9.:-]{0,252}$/;
const USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;
const ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

export interface IosDeviceConfig {
  enabled: boolean;
  host: string;
  port: number;
  user: string;
  hostAlias: string;
  /** Private management key (host side, never in a drone). */
  manageKey: string;
  syncIntervalSec: number;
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
 * block without `"enabled": true` is off.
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
      hostAlias: s("hostAlias", "ios-dev", ALIAS_RE),
      manageKey: isAbsolute(mk) ? mk : resolve(socketDir, mk),
      syncIntervalSec: n("syncIntervalSec", 600, 30, 86_400),
    },
  };
}

/** The drone's ssh config (Host <alias>), with paths as the drone sees them. */
export function droneSshConfig(cfg: Pick<IosDeviceConfig, "host" | "port" | "user" | "hostAlias">): string {
  const dir = `${DRONE_SOCKET_DIR}/devices`;
  return [
    "# Written by hatchery-creds (devices.ios). Do not edit: it is rewritten on every drone start.",
    `Host ${cfg.hostAlias}`,
    `  HostName ${cfg.host}`,
    `  Port ${cfg.port}`,
    `  User ${cfg.user}`,
    `  IdentityFile ${dir}/${KEY_NAME}`,
    // Copy made by hatchery-devices-setup when the drone user cannot read the mounted key.
    `  IdentityFile ~/.ssh/hatchery-devices/${KEY_NAME}`,
    "  IdentitiesOnly yes",
    `  UserKnownHostsFile ${dir}/known_hosts ~/.ssh/known_hosts`,
    "  StrictHostKeyChecking accept-new",
    "  BatchMode yes",
    "  ConnectTimeout 10",
    "  ServerAliveInterval 15",
    "  LogLevel ERROR",
    "",
  ].join("\n");
}

export interface RemoteResult {
  code: number;
  stdout: string;
  stderr: string;
}
/** Runs one management command on the VM (`sync`, `list`, `reap`). */
export type Remote = (command: "sync" | "list" | "reap", stdin: string) => Promise<RemoteResult>;

/** The real Remote: OpenSSH with the management key; learns the VM's host key on first contact. */
export function sshRemote(cfg: IosDeviceConfig, knownHosts: string, sshBin = "ssh"): Remote {
  return (command, stdin) =>
    new Promise((res) => {
      const args = [
        "-i", cfg.manageKey,
        "-p", String(cfg.port),
        "-o", "IdentitiesOnly=yes",
        "-o", "BatchMode=yes",
        "-o", "ConnectTimeout=10",
        "-o", "ServerAliveInterval=15",
        "-o", "StrictHostKeyChecking=accept-new",
        "-o", "HashKnownHosts=no",
        "-o", `UserKnownHostsFile=${knownHosts}`,
        "-o", "LogLevel=ERROR",
        "-l", cfg.user,
        "--", cfg.host, command,
      ];
      const child = execFile(sshBin, args, { encoding: "utf8", timeout: 120_000, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
        const code = err ? (typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : 255) : 0;
        res({ code, stdout, stderr: stderr || (err && !stdout ? err.message : "") });
      });
      child.stdin?.end(stdin);
    });
}

export interface IosDevicesOptions {
  cfg: IosDeviceConfig;
  socketDir: string;
  /** Names of all existing drones/envs (any state). Throw if unknown — a sync then does nothing. */
  listDrones: () => Promise<string[]>;
  remote?: Remote;
  keygen?: (path: string, comment: string) => Promise<void>;
  log?: (msg: string) => void;
}

function keygen(path: string, comment: string): Promise<void> {
  return new Promise((res, rej) => {
    execFile("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", comment, "-f", path], (err, _o, stderr) =>
      err ? rej(new Error(`ssh-keygen failed: ${(stderr || err.message).trim()}`)) : res(),
    );
  });
}

export interface SyncResult {
  ok: boolean;
  drones: string[];
  message: string;
}

export class IosDevices {
  readonly cfg: IosDeviceConfig;
  private readonly socketDir: string;
  private readonly listDrones: () => Promise<string[]>;
  private readonly remote: Remote;
  private readonly keygen: (path: string, comment: string) => Promise<void>;
  private readonly log: (msg: string) => void;
  private running: Promise<SyncResult> | null = null;
  private again = false;
  private debounce: NodeJS.Timeout | null = null;
  private timer: NodeJS.Timeout | null = null;
  private lastError = "";
  /** Per-drone key creation in flight (start event and sync can race). */
  private readonly ensuring = new Map<string, Promise<string>>();

  constructor(o: IosDevicesOptions) {
    this.cfg = o.cfg;
    this.socketDir = o.socketDir;
    this.listDrones = o.listDrones;
    this.remote = o.remote ?? sshRemote(o.cfg, this.knownHostsPath());
    this.keygen = o.keygen ?? keygen;
    this.log = o.log ?? ((m) => console.log(`[devices.ios] ${m}`));
  }

  knownHostsPath(): string {
    return join(devicesDir(this.socketDir), "known_hosts");
  }

  droneDir(drone: string): string {
    if (!DRONE_RE.test(drone)) throw new Error(`devices.ios: invalid drone name ${JSON.stringify(drone)}`);
    return join(this.socketDir, drone, "devices");
  }

  /** Owner for the drone's private key: the owner of its socket dir, or 1000 if that is root. */
  private owner(drone: string): { uid: number; gid: number } {
    try {
      const st = statSync(join(this.socketDir, drone));
      if (st.uid !== 0) return { uid: st.uid, gid: st.gid };
    } catch {}
    return { uid: FALLBACK_UID, gid: FALLBACK_UID };
  }

  /**
   * Keypair + ssh_config for one drone; returns the public key ("type base64").
   * Idempotent. The private key belongs to the drone user (0600) so the drone's
   * ssh accepts it; ssh_config and known_hosts stay with the service (root),
   * which ssh accepts for included files whoever the drone user is.
   */
  ensureKey(drone: string): Promise<string> {
    const cur = this.ensuring.get(drone);
    if (cur) return cur;
    const p = this.#ensureKey(drone).finally(() => this.ensuring.delete(drone));
    this.ensuring.set(drone, p);
    return p;
  }

  async #ensureKey(drone: string): Promise<string> {
    const dir = this.droneDir(drone);
    mkdirSync(dir, { recursive: true, mode: 0o755 });
    chmodSync(dir, 0o755);
    const key = join(dir, KEY_NAME);
    if (!existsSync(key) || !existsSync(`${key}.pub`)) {
      rmSync(key, { force: true });
      rmSync(`${key}.pub`, { force: true });
      await this.keygen(key, `hatchery-drone:${drone}`);
    }
    const { uid, gid } = this.owner(drone);
    try {
      chownSync(key, uid, gid);
    } catch {
      // not root (tests, a dev run): the key stays ours
    }
    chmodSync(key, 0o600);
    this.#writeIfChanged(join(dir, "ssh_config"), droneSshConfig(this.cfg));
    this.#copyKnownHosts(dir);
    const pub = readFileSync(`${key}.pub`, "utf8").trim().split(/\s+/);
    if (pub.length < 2) throw new Error(`devices.ios: unreadable public key ${key}.pub`);
    return `${pub[0]} ${pub[1]}`;
  }

  #writeIfChanged(path: string, content: string): void {
    try {
      if (readFileSync(path, "utf8") === content) return;
    } catch {}
    const tmp = `${path}.tmp-${process.pid}`;
    writeFileSync(tmp, content, { mode: 0o644 });
    chmodSync(tmp, 0o644);
    renameSync(tmp, path);
  }

  #copyKnownHosts(dir: string): void {
    try {
      const kh = readFileSync(this.knownHostsPath(), "utf8");
      if (kh.trim()) this.#writeIfChanged(join(dir, "known_hosts"), kh);
    } catch {}
  }

  /** Drone removed (slay / env rm): forget its key; the next sync drops its line on the VM. */
  removeKey(drone: string): void {
    if (!DRONE_RE.test(drone)) return;
    rmSync(this.droneDir(drone), { recursive: true, force: true });
  }

  /**
   * Make the VM's drone lines match the drones that exist. One at a time; a
   * call while one runs is folded into one more run afterwards.
   */
  sync(): Promise<SyncResult> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    const run = async (): Promise<SyncResult> => {
      let r: SyncResult;
      do {
        this.again = false;
        r = await this.#syncOnce();
      } while (this.again);
      return r;
    };
    this.running = run().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  async #syncOnce(): Promise<SyncResult> {
    let drones: string[];
    try {
      drones = [...new Set(await this.listDrones())].filter((d) => DRONE_RE.test(d)).sort();
    } catch (err) {
      // Never sync from an incomplete view: that would remove keys of live drones.
      return this.#failed([], `drone list unavailable (${err instanceof Error ? err.message : err})`);
    }
    const lines: string[] = [];
    for (const d of drones) {
      try {
        lines.push(`${d} ${await this.ensureKey(d)}`);
      } catch (err) {
        // A key we cannot read must not silently drop the drone's line: skip this round.
        return this.#failed(drones, `key for ${d} failed (${err instanceof Error ? err.message : err})`);
      }
    }
    if (!existsSync(this.cfg.manageKey)) {
      return this.#failed(drones, `management key ${this.cfg.manageKey} is missing (see docs/devices.mdx)`);
    }
    mkdirSync(dirname(this.knownHostsPath()), { recursive: true, mode: 0o700 });
    const r = await this.remote("sync", lines.length ? lines.join("\n") + "\n" : "");
    if (r.code !== 0) {
      return this.#failed(drones, `VM ${this.cfg.host} not reached or refused (exit ${r.code}): ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
    }
    // The host key is known now (accept-new): hand it to every drone.
    for (const d of drones) {
      try {
        this.#copyKnownHosts(this.droneDir(d));
      } catch {}
    }
    const message = r.stdout.trim();
    if (this.lastError || /added [1-9]|removed [1-9]/.test(message)) this.log(`synced ${drones.length} drone key(s): ${message}`);
    this.lastError = "";
    return { ok: true, drones, message };
  }

  #failed(drones: string[], message: string): SyncResult {
    // Log once per distinct problem, not every 10 minutes.
    if (message !== this.lastError) this.log(`sync failed, retrying on the next event or in ${Math.round(this.cfg.syncIntervalSec / 60)} min: ${message}`);
    this.lastError = message;
    return { ok: false, drones, message };
  }

  /** Debounced sync (several events in a row become one ssh call). Never throws. */
  requestSync(delayMs = 1000): void {
    if (this.debounce) clearTimeout(this.debounce);
    this.debounce = setTimeout(() => {
      this.debounce = null;
      this.sync().catch((err) => this.log(`sync crashed: ${err instanceof Error ? err.message : err}`));
    }, delayMs);
    this.debounce.unref?.();
  }

  /** A drone/env (re)started: its key and ssh_config exist right away, the VM follows. */
  async onStart(drone: string): Promise<void> {
    try {
      await this.ensureKey(drone);
    } catch (err) {
      this.log(`key for ${drone} failed: ${err instanceof Error ? err.message : err}`);
    }
    this.requestSync();
  }

  onDestroy(drone: string): void {
    try {
      this.removeKey(drone);
    } catch (err) {
      this.log(`removing the key of ${drone} failed: ${err instanceof Error ? err.message : err}`);
    }
    this.requestSync();
  }

  /** Periodic sync plus an idle-simulator reap on the VM (the VM's own launchd job is the other half). */
  startTimer(): void {
    if (this.timer) return;
    const tick = async () => {
      const r = await this.sync().catch(() => null);
      if (r?.ok) await this.remote("reap", "").catch(() => null);
    };
    this.timer = setInterval(() => void tick(), this.cfg.syncIntervalSec * 1000);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.debounce) clearTimeout(this.debounce);
    this.timer = this.debounce = null;
  }
}
