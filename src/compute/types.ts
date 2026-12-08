/**
 * Shared contracts for hatchery-compute (issue #10).
 *
 * Agents (Claude Code sessions inside drones) rent disposable worker machines
 * through a per-drone Unix socket (`compute.sock`). The creds-service on the
 * host owns every real credential (the provider token) and enforces all
 * limits; the drone only ever sees per-machine SSH keys. Code moves only over
 * SSH: the drone pushes to root@<machine>:/work and fetches back from there.
 *
 * Module map (each file owns one concern):
 *   hetzner.ts    Hetzner Cloud implementation of ComputeProvider
 *   policy.ts     limit + budget checks (pure functions)
 *   ledger.ts     persistent machine/run state + cost accounting
 *   cloudinit.ts  user-data for a worker (SSH key, ready marker)
 *   ssh.ts        per-machine keypairs, ssh exec, readiness probe
 *   service.ts    ComputeService: the operations behind the tools
 *   socket.ts     HTTP-over-Unix-socket API per drone (compute.sock)
 *   reaper.ts     cleanup loop: expired / orphaned / never-ready machines
 */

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
}

export interface ComputeProvider {
  readonly name: string;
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
  /** Image name or snapshot id. Default "docker-ce" (Hetzner app image). */
  image: string;
  /** Identifies this host in labels, default os.hostname(). */
  hostId: string;
  limits: Limits;
  /** Seconds a machine may take to become ready before the reaper kills it. Default 600. */
  bootTimeoutSec: number;
  /** A run without heartbeat for this long is dead. Default 900. */
  runStaleSec: number;
  /** Reaper interval. Default 300. */
  reapIntervalSec: number;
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
  /** RAM of the machine type in GB (for the Machine view). */
  ramGb?: number;
  eurPerHour: number;
  reason: string;
  ip: string;
  createdAt: string; // ISO
  expiresAt: string; // ISO
  readyAt?: string; // ISO, set once the readiness probe succeeded
  destroyedAt?: string; // ISO
  destroyReason?: string; // "agent" | "expired" | "orphaned" | "boot-timeout" | "resize" | "manual"
  /** Path (host side) of the private key, under <socketDir>/_compute/keys/. */
  keyPath: string;
  /** Paths of rescue bundles written before destroy. */
  rescued?: string[];
}

export interface RunRecord {
  id: string;
  drone: string;
  lastSeen: string; // ISO
}

export interface ComputeState {
  version: 1;
  machines: MachineRecord[];
  runs: RunRecord[];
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
