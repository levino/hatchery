/**
 * Fakes for compute tests (not a test file itself): in-memory provider,
 * scripted ssh module, and a deps factory on a tmp dir.
 */
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dockerHostUrl, gitSshCommand, type ExecResult } from "./ssh.ts";
import { Ledger } from "./ledger.ts";
import { ComputeService, type ComputeDeps, type Ssh } from "./service.ts";
import type { ComputeConfig, ComputeProvider, CreateSpec, Offer, ProviderMachine } from "./types.ts";

export const HETZNER_TOKEN = "HETZNER-SECRET-TOKEN-0123456789";

export const OFFERS: Offer[] = [
  { type: "cx22", cores: 2, ramGb: 4, diskGb: 40, eurPerHour: 0.01, arch: "x86", cpuType: "shared" },
  { type: "ccx23", cores: 4, ramGb: 16, diskGb: 160, eurPerHour: 1, arch: "x86", cpuType: "dedicated" },
  { type: "cx43", cores: 8, ramGb: 16, diskGb: 160, eurPerHour: 0.03, arch: "x86", cpuType: "shared" },
  { type: "cx53", cores: 16, ramGb: 32, diskGb: 320, eurPerHour: 0.056, arch: "x86", cpuType: "shared" },
  // Fallbacks of the default cx53 (same RAM); prices are made up for the tests.
  { type: "cpx51", cores: 16, ramGb: 32, diskGb: 360, eurPerHour: 0.07, arch: "x86", cpuType: "shared" },
  { type: "ccx33", cores: 8, ramGb: 32, diskGb: 240, eurPerHour: 0.12, arch: "x86", cpuType: "dedicated" },
  { type: "ccx63", cores: 48, ramGb: 192, diskGb: 960, eurPerHour: 5, arch: "x86", cpuType: "dedicated" },
];

export class FakeProvider implements ComputeProvider {
  readonly name = "hetzner";
  machines = new Map<string, ProviderMachine>();
  created: CreateSpec[] = [];
  destroyed: string[] = [];
  seq = 100;
  ipSeq = 1;
  createDelayMs = 0;
  /** Assign the IP only on the n-th list() call after create (0 = in create()). */
  ipAfterLists = 0;
  failCreate: Error | null = null;
  /** Clock for createdAt (makeKit: the kit's fake clock). */
  now: () => Date = () => new Date();
  /** Locations create() was called with, in order. */
  locations: (string | undefined)[] = [];
  private pendingIp = new Map<string, { ip: string; lists: number }>();

  async offers(): Promise<Offer[]> {
    return OFFERS;
  }
  async create(spec: CreateSpec): Promise<{ id: string; ip: string }> {
    if (this.createDelayMs) await new Promise((r) => setTimeout(r, this.createDelayMs));
    this.locations.push(spec.location);
    if (this.failCreate) throw this.failCreate;
    this.created.push(spec);
    const id = String(++this.seq);
    const ip = `10.0.0.${this.ipSeq++}`;
    const late = this.ipAfterLists > 0;
    this.machines.set(id, {
      id,
      name: spec.name,
      ip: late ? "" : ip,
      status: "running",
      type: spec.type,
      createdAt: this.now(),
      labels: { ...spec.labels },
    });
    if (late) this.pendingIp.set(id, { ip, lists: 0 });
    return { id, ip: late ? "" : ip };
  }
  async destroy(id: string): Promise<void> {
    this.destroyed.push(id);
    this.machines.delete(id);
  }
  async list(labels: Record<string, string>): Promise<ProviderMachine[]> {
    for (const [id, p] of this.pendingIp) {
      if (++p.lists >= this.ipAfterLists) {
        const m = this.machines.get(id);
        if (m) m.ip = p.ip;
        this.pendingIp.delete(id);
      }
    }
    return [...this.machines.values()].filter((m) => Object.entries(labels).every(([k, v]) => m.labels[k] === v));
  }
}

export interface ExecCall {
  host: string;
  keyPath: string;
  command: string;
  timeoutSec?: number;
  env?: Record<string, string>;
  connectTimeoutSec?: number;
}

export interface DownloadCall {
  host: string;
  keyPath: string;
  remotePath: string;
  localPath: string;
}

export function fakeSsh(opts: {
  ready?: (host: string) => boolean;
  exec?: (c: ExecCall) => Partial<ExecResult> | Promise<Partial<ExecResult>>;
  /** Default: copy the local file `remotePath` (tests run machine scripts locally). */
  download?: (c: DownloadCall) => void | Promise<void>;
} = {}) {
  const calls: ExecCall[] = [];
  const downloads: DownloadCall[] = [];
  const ssh: Ssh = {
    async generateKeyPair(dir: string, name: string) {
      mkdirSync(dir, { recursive: true });
      const privateKeyPath = join(dir, name);
      const privateKey = `-----BEGIN OPENSSH PRIVATE KEY-----\nfake-${name}\n-----END OPENSSH PRIVATE KEY-----\n`;
      const publicKey = `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeKey${name.replace(/-/g, "")} hatchery-compute-${name}`;
      writeFileSync(privateKeyPath, privateKey, { mode: 0o600 });
      writeFileSync(`${privateKeyPath}.pub`, publicKey + "\n");
      return { privateKeyPath, privateKey, publicKey };
    },
    async removeKeyPair(dir: string, name: string) {
      rmSync(join(dir, name), { force: true });
      rmSync(join(dir, `${name}.pub`), { force: true });
    },
    async sshExec(o) {
      calls.push({ ...o });
      const r = await (opts.exec?.(o) ?? {});
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, ...r };
    },
    async sshDownload(o) {
      downloads.push({ host: o.host, keyPath: o.keyPath, remotePath: o.remotePath, localPath: o.localPath });
      if (opts.download) await opts.download(o);
      else copyFileSync(o.remotePath, o.localPath);
      return statSync(o.localPath).size;
    },
    async waitReady(o) {
      return opts.ready ? opts.ready(o.host) : true;
    },
    gitSshCommand,
    dockerHostUrl,
  };
  return { ssh, calls, downloads };
}

export function testConfig(over: Partial<ComputeConfig> = {}): ComputeConfig {
  return {
    enabled: true,
    provider: "hetzner",
    hetznerToken: HETZNER_TOKEN,
    location: "nbg1",
    fallbackLocations: ["fsn1", "hel1"],
    fallbackTypes: ["cx22"],
    image: "docker-ce",
    hostId: "testhost",
    limits: { dailyBudgetEur: 20, maxMachines: 6, maxMachinesPerDrone: 3, maxCores: 16, maxHours: 8, defaultHours: 2 },
    bootTimeoutSec: 2,
    runStaleSec: 900,
    reapIntervalSec: 300,
    defaultType: "cx43",
    idleMinutes: 20,
    hourEndMinutes: 8,
    upgradeAfterMinutes: 45,
    retiringMaxMinutes: 15,
    rescueRetentionDays: 7,
    rescueMaxMbPerDrone: 2048,
    firewall: null,
    ...over,
  };
}

export interface Kit {
  dir: string;
  socketDir: string;
  provider: FakeProvider;
  ledger: Ledger;
  ssh: ReturnType<typeof fakeSsh>;
  running: string[];
  logs: string[];
  deps: ComputeDeps;
  svc: ComputeService;
  clock: { t: number };
  cleanup(): void;
}

export function makeKit(over: {
  cfg?: Partial<ComputeConfig>;
  ssh?: Parameters<typeof fakeSsh>[0];
  deps?: Partial<ComputeDeps>;
} = {}): Kit {
  const dir = mkdtempSync(join(tmpdir(), "compute-test-"));
  const socketDir = join(dir, "sockets");
  mkdirSync(socketDir, { recursive: true });
  const provider = new FakeProvider();
  const ledger = new Ledger(join(socketDir, "_compute"));
  const ssh = fakeSsh(over.ssh);
  const running = ["hatchery-org-alpha", "hatchery-org-beta"];
  const logs: string[] = [];
  const clock = { t: Date.parse("2026-12-08T10:00:00.000Z") };
  provider.now = () => new Date(clock.t);
  let rnd = 0;
  const cfg = testConfig(over.cfg);
  const deps: ComputeDeps = {
    cfg,
    provider,
    ledger,
    docker: { runningDrones: async () => running },
    ssh: ssh.ssh,
    socketDir,
    now: () => new Date(clock.t),
    log: (l) => logs.push(l),
    random: () => `r${String(++rnd).padStart(7, "0")}`,
    ipPollMs: 5,
    readyIntervalSec: 0.01,
    ...over.deps,
  };
  return {
    dir,
    socketDir,
    provider,
    ledger,
    ssh,
    running,
    logs,
    deps,
    svc: new ComputeService(deps),
    clock,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** Capture console.log/error output while fn runs. */
export async function captureConsole<T>(fn: () => Promise<T>): Promise<{ result: T | undefined; error: unknown; output: string }> {
  const out: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...a: unknown[]) => out.push(a.map(String).join(" "));
  console.error = (...a: unknown[]) => out.push(a.map((x) => (x instanceof Error ? `${x.message}\n${x.stack}` : String(x))).join(" "));
  try {
    return { result: await fn(), error: undefined, output: out.join("\n") };
  } catch (error) {
    return { result: undefined, error, output: out.join("\n") };
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
}
