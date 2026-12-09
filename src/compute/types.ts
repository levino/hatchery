/**
 * Shared contracts for hatchery-compute (issue #10).
 *
 * Each drone normally has ONE shared "work machine" (Hetzner Cloud) that all of
 * its agents use, each in its own folder /work/<agent>. Agents get it through a
 * per-drone Unix socket (`compute.sock`). The creds-service on the host owns
 * every real credential (the provider token) and enforces all limits; the drone
 * only ever sees per-machine SSH keys. Code moves only over SSH: the drone
 * pushes to root@<machine>:/work/<agent> and fetches back from there.
 *
 * Module map (each file owns one concern):
 *   hetzner.ts    Hetzner Cloud implementation of ComputeProvider
 *   policy.ts     limit + budget checks (pure functions)
 *   ledger.ts     persistent machine/run state + cost accounting
 *   cloudinit.ts  user-data for a worker (SSH key, workdir helper, ready marker),
 *                 plus the load-sample and rescue scripts run on it
 *   load.ts       load samples -> load/billing/idle view (pure functions)
 *   ssh.ts        per-machine keypairs, ssh exec, readiness probe
 *   service.ts    ComputeService: the operations behind the tools
 *   socket.ts     HTTP-over-Unix-socket API per drone (compute.sock)
 *   reaper.ts     cleanup loop: samples load, then deletes expired / idle at
 *                 hour end / orphaned / never-ready machines; rescue retention
 */

import type { TailnetConfig } from "./tailnet.ts";

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

export interface Offer {
  /** Provider type name, e.g. "ccx23". */
  type: string;
  cores: number;
  ramGb: number;
  diskGb: number;
  /** Gross price per started hour in EUR for the configured location. */
  eurPerHour: number;
  /** CPU architecture, "x86" or "arm". */
  arch: string;
  /** "dedicated" or "shared" vCPU. */
  cpuType: string;
  /** Locations where the type can be created right now (absent = unknown, try anyway). */
  locations?: string[];
  /** offers(): the type is larger than the project's learned core headroom (see ProviderLimit). */
  overCoreLimit?: boolean;
}

export interface CreateSpec {
  /** Unique, DNS-safe server name, e.g. "hc-<drone-short>-<rand>". */
  name: string;
  type: string;
  /** Image name or snapshot id (as string). */
  image: string;
  /** cloud-init user-data. */
  userData: string;
  labels: Record<string, string>;
  /** Default: the provider's configured location. */
  location?: string;
}

export interface ProviderMachine {
  id: string;
  name: string;
  /** Public IPv4 (or IPv6 if no v4), "" while not yet assigned. */
  ip: string;
  status: string;
  type: string;
  createdAt: Date;
  labels: Record<string, string>;
  /** Cores / vCPU kind of its type, if the provider says (for the project core usage). */
  cores?: number;
  cpuType?: string;
}

export interface ComputeProvider {
  readonly name: string;
  /**
   * Called once at service start: e.g. ensure the cloud firewall (Hetzner). Returns
   * a line for the log. create() does the same lazily if this failed or was not called.
   */
  prepare?(): Promise<string>;
  offers(): Promise<Offer[]>;
  create(spec: CreateSpec): Promise<{ id: string; ip: string }>;
  /** Idempotent: deleting an unknown id resolves. Deletes, never stops (stopped servers are billed). */
  destroy(id: string): Promise<void>;
  /** Machines carrying ALL of the given labels. */
  list(labels: Record<string, string>): Promise<ProviderMachine[]>;
}

/** Labels on every worker. Hetzner label values: <=63 chars, [a-z0-9A-Z._-], must start/end alnum. */
export const LABEL = {
  managed: "hatchery.managed", // "true"
  drone: "hatchery.drone", // drone name (shortened if needed, see labelValue())
  agent: "hatchery.agent", // free-form agent name given by the caller
  run: "hatchery.run", // session id of the MCP shim (heartbeat key)
  expires: "hatchery.expires", // unix seconds
  host: "hatchery.host", // which hatchery host created it (several hosts may share a project)
} as const;

// ---------------------------------------------------------------------------
// Configuration (config.json "compute" block + env)
// ---------------------------------------------------------------------------

export interface ComputeConfig {
  enabled: boolean;
  provider: "hetzner";
  /** HATCHERY_HETZNER_TOKEN */
  hetznerToken: string;
  /** Hetzner location, default "nbg1". */
  location: string;
  /**
   * Tried in order when `location` has no capacity for the type (same network
   * zone, eu-central). Default ["fsn1", "hel1"]; [] = no fallback.
   */
  fallbackLocations: string[];
  /**
   * Tried in order when the DEFAULT type has no capacity in any location
   * (never when the caller named a type). Default ["cx33"].
   */
  fallbackTypes: string[];
  /** Image name or snapshot id. Default "docker-ce" (Hetzner app image). */
  image: string;
  /** Identifies this host in labels, default os.hostname(). */
  hostId: string;
  limits: Limits;
  /** Seconds a machine may take to become ready before the reaper kills it. Default 600. */
  bootTimeoutSec: number;
  /** A run without heartbeat for this long is dead. Default 900. */
  runStaleSec: number;
  /** Reaper (and load sampling) interval. Default 300. */
  reapIntervalSec: number;
  /** Type for create when the caller names none. Default "cx43". */
  defaultType: string;
  /** A machine idle this long is deleted at the end of its paid hour. Default 20. */
  idleMinutes: number;
  /** "End of the paid hour" = at most this many minutes left in it. Default 8. */
  hourEndMinutes: number;
  /** upgradeSuggested once load5 >= cores for this long. Default 45. */
  upgradeAfterMinutes: number;
  /**
   * A retiring machine (replaced by resize) is deleted as soon as a sample shows no
   * SSH session, and at the latest this many minutes after it retired — whatever
   * its paid hour (rescue first, as always).
   */
  retiringMaxMinutes: number;
  /** Rescue bundles older than this are deleted. Default 7. */
  rescueRetentionDays: number;
  /** Cap for all rescue bundles of one drone, oldest deleted first. Default 2048. */
  rescueMaxMbPerDrone: number;
  /**
   * compute.firewall: the cloud firewall every worker gets (inbound ssh + icmp from sourceIps
   * only). null = none. sourceIps absent = the host's public addresses, detected at start.
   */
  firewall: { name: string; sourceIps?: string[] } | null;
  /** compute.tailnet (src/compute/tailnet.ts); null/absent = machines don't join the tailnet. */
  tailnet?: TailnetConfig | null;
}

export interface Limits {
  /** Spend cap per calendar day (Europe/Berlin), EUR, across all drones. */
  dailyBudgetEur: number;
  /** Concurrent machines across all drones. */
  maxMachines: number;
  /** Concurrent machines per drone. */
  maxMachinesPerDrone: number;
  /** Largest allowed machine, in cores. */
  maxCores: number;
  /** Upper bound for max_hours. */
  maxHours: number;
  /** Default for max_hours when the caller omits it. */
  defaultHours: number;
}

// ---------------------------------------------------------------------------
// Ledger (persistent state, <socketDir>/_compute/state.json)
// ---------------------------------------------------------------------------

export interface MachineRecord {
  /** Provider id. */
  id: string;
  name: string;
  provider: string;
  drone: string;
  agent: string;
  run: string;
  type: string;
  cores: number;
  /** Provider location it runs in (absent on records from before 1.15 = cfg.location). */
  location?: string;
  /** Capacity fallback: why it runs in another location / as a smaller type than asked. */
  placementNote?: string;
  /** RAM of the machine type in GB (for the Machine view). */
  ramGb?: number;
  eurPerHour: number;
  reason: string;
  ip: string;
  createdAt: string; // ISO
  expiresAt: string; // ISO
  readyAt?: string; // ISO, set once the readiness probe succeeded
  /** Hostname in the tailnet (compute.tailnet), = name; absent if it did not join. */
  tailnetHost?: string;
  /** ACL tag the machine joined with, e.g. "tag:hc-contro". */
  tailnetTag?: string;
  destroyedAt?: string; // ISO
  destroyReason?: string; // "agent" | "expired" | "idle-hour-end" | "orphaned" | "boot-timeout" | "manual"
  /** Path (host side) of the private key, under <socketDir>/_compute/keys/. */
  keyPath: string;
  /** Paths of rescue bundles written before destroy. */
  rescued?: string[];
  /** Replaced by a newer machine (resize): no longer handed out by create, deleted when idle at its hour end. */
  retiring?: boolean;
  retiredAt?: string; // ISO
  /**
   * Why this machine exists: "first work machine of the drone", "no active work machine",
   * "upgradeSuggested on <old>: <reason>" or "override: <reason>" or "replacement of <old> (same type T): <reason>" (resize).
   */
  createdBecause?: string;
  /** Last load samples, oldest first (at most SAMPLE_KEEP). */
  samples?: LoadSample[];
  /** Last moment the machine was in use: create/exec through the service, or a busy sample. See load.ts. */
  lastBusyAt?: string; // ISO
  /** Runs (MCP sessions) that got it from create or ran exec on it. */
  users?: MachineUser[];
  /** Entries of /work at the last sample. */
  workDirs?: string[];
  /** Last use per /work folder, from the last sample. */
  workDirUse?: WorkDirUse[];
}

/** A /work folder and its last use (hatchery-workdir or exec with that workdir). */
export interface WorkDirUse {
  name: string;
  lastUsedAt: string; // ISO
  lastUsedBy: string;
}

export interface MachineUser {
  run: string;
  agent: string;
  at: string; // ISO, last create/exec
}

/** One `sampleScript` run on a machine. */
export interface LoadSample {
  at: string; // ISO
  load1: number;
  load5: number;
  load15: number;
  cores: number;
  memUsedPct: number;
  /** SSH sessions running a command or shell (not `ssh -N` forwards), other than the sampler's own; -1 if unknown. */
  sshSessions: number;
  /** Cumulative oom_kill counter of the kernel (/proc/vmstat); -1 if unknown. */
  oomKills: number;
}

export interface RunRecord {
  id: string;
  drone: string;
  lastSeen: string; // ISO
}

/**
 * What the provider told us about the project's resource limit the last time
 * it refused a create with resource_limit_exceeded. Hetzner has no API for the
 * project limits, so this is the only way to know them: the limit is at least
 * `coresInUse` and below `coresInUse + requestedCores`.
 */
export interface ProviderLimit {
  at: string; // ISO
  code: string;
  message: string;
  type: string;
  requestedCores: number;
  /** "shared" | "dedicated" of the refused type; usage was counted for this kind only, if known. */
  cpuType: string;
  /** Cores of the project's servers at that moment (all servers, not only ours); -1 if unknown. */
  coresInUse: number;
  /** Upper bound of the limit: coresInUse + requestedCores - 1; -1 if unknown. */
  maxCores: number;
  /** Every type of this cpuType refused for the limit since (newest last): offers marks them overCoreLimit. */
  refusedTypes?: string[];
}

export interface ComputeState {
  version: 1;
  machines: MachineRecord[];
  runs: RunRecord[];
  /** One per cpuType ("shared", "dedicated"): Hetzner limits them separately. */
  providerLimits?: ProviderLimit[];
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** A limit refused the request. Rendered to the agent verbatim (HTTP 403). */
export class LimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LimitError";
  }
}

/** Caller error (unknown machine, bad args). HTTP 400/404. */
export class RequestError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "RequestError";
    this.status = status;
  }
}
