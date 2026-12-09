/**
 * ComputeService: the operations behind compute.sock (see docs/compute.mdx).
 *
 * Every drone-facing method takes the calling drone's name as its first
 * argument and only ever sees that drone's machines; anything else is a 404
 * that echoes only the name the caller sent. All provider errors pass through
 * redact() before they reach a response or a log line.
 */
import { randomBytes } from "node:crypto";
import { readFileSync, statfsSync } from "node:fs";
import { cpus, freemem, loadavg } from "node:os";
import { join } from "node:path";
import type * as SshModule from "./ssh.ts";
import type { MachineTailnet } from "./tailnet.ts";
import { backgroundScript, BG_LOG_DIR, BG_LOG_DIR_ROOT, workerUserData, WORK_DIR, WORKDIR_ENV, WORKDIR_HELPER, WORKDIR_RE, WORKDIR_USED } from "./cloudinit.ts";
import { NODE_ENV_SNIPPET } from "./toolchain.ts";
import { classifyCreateError, labelValue } from "./hetzner.ts";
import type { Ledger } from "./ledger.ts";
import { machineStatus, type MachineStatus } from "./load.ts";
import { budgetLeft, checkCreate, clampHours, costSoFar, filterOffers, spentToday } from "./policy.ts";
import { LABEL, LimitError, RequestError } from "./types.ts";
import { sampleMachine } from "./reaper.ts";
import type { ComputeConfig, ComputeProvider, CreateSpec, MachineRecord, Offer, ProviderLimit, ProviderMachine } from "./types.ts";
import { msg } from "../zerg.ts";

export type Ssh = Pick<
  typeof SshModule,
  "generateKeyPair" | "removeKeyPair" | "sshExec" | "sshDownload" | "waitReady" | "gitSshCommand" | "dockerHostUrl"
>;

export interface ComputeDeps {
  cfg: ComputeConfig;
  provider: ComputeProvider;
  ledger: Ledger;
  docker: { runningDrones(): Promise<string[]> };
  ssh: Ssh;
  socketDir: string;
  now?: () => Date;
  log?: (line: string) => void;
  /** 8 chars [a-z0-9] for machine names. */
  random?: () => string;
  /** Poll interval while the provider has not assigned an IP yet. Default 3000. */
  ipPollMs?: number;
  /** Interval for the readiness probe. Default 5. */
  readyIntervalSec?: number;
  /** A boot probe resumed after a restart gets at least this long, even past bootTimeoutSec. Default 60. */
  resumeMinSec?: number;
  tz?: string;
  /** Join machines to the tailnet (compute.tailnet + HATCHERY_HEADSCALE_API_KEY); absent = they don't. */
  tailnet?: MachineTailnet | null;
}

export interface CreateRequest {
  /** Default cfg.defaultType. */
  type?: string;
  reason: string;
  max_hours?: number;
  agent?: string;
}

/** What replace() (resize) works with; never sent by a client to create. */
interface ReplaceRequest extends CreateRequest {
  /**
   * The work machine the caller last saw. If that one was already replaced,
   * the replacement is returned (`reused: true`) instead of a third machine.
   */
  from?: string;
  /** Without upgradeSuggested: the caller insists (with a reason); logged as createdBecause. */
  override?: boolean;
}

export interface ResizeRequest {
  /** Default: the current machine's type (a fresh machine of the same size, for a broken one). */
  type?: string;
  reason: string;
  agent?: string;
  override?: boolean;
}

export interface Machine extends MachineStatus {
  name: string;
  type: string;
  cores: number;
  ramGb: number;
  ip: string;
  sshUser: "root";
  privateKey: string;
  /** Where sshCommand expects the private key inside the drone. */
  keyFile: string;
  sshCommand: string;
  dockerHost: string;
  agent: string;
  reason: string;
  createdAt: string;
  expiresAt: string;
  ready: boolean;
  costEur: number;
  /** Tailnet hostname (FQDN if compute.tailnet.domain is set): previews at http://<tailnetHost>:<port>. */
  tailnetHost?: string;
  /** This is the drone's current work machine (the one create hands out). */
  active: boolean;
  /** "booting" (created, readiness probe still running: create waits for it), "ready" or "retiring". */
  state: MachineState;
  /** state "booting": seconds since it was created. */
  bootingSec?: number;
  /** Provider location it runs in. */
  location: string;
  /** Set when capacity fallback placed it elsewhere / as another type than asked. */
  placementNote?: string;
  /** Why it was created (see MachineRecord.createdBecause). */
  createdBecause?: string;
  /** Retiring machines: where to move (handover). */
  notice?: string;
  replacedBy?: string;
}

export type MachineState = "booting" | "ready" | "retiring";

export interface ExecResponse {
  exitCode: number;
  stdout: string;
  stderr: string;
  /** background: true — started detached; pid (own process group) and log file on the machine. */
  background?: boolean;
  pid?: number;
  log?: string;
  hint?: string;
  /** On a retiring machine: where to move. */
  notice?: string;
  replacedBy?: string;
}

export interface AdminRow {
  name: string;
  id: string;
  drone: string;
  agent: string;
  type: string;
  createdAt: string;
  expiresAt: string;
  costEur: number;
  ready: boolean;
  location?: string;
  retiring?: boolean;
  idleMinutes?: number;
  load5?: number | null;
  /** "live" | "destroyed" | "foreign" (at the provider, not in the ledger) | "missing" (in the ledger, not at the provider) */
  state: string;
  destroyReason?: string;
  tailnetHost?: string;
}

const OFFER_CACHE_MS = 10 * 60_000;
const EXEC_DEFAULT_SEC = 600;
const EXEC_MAX_SEC = 3600;
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const RUN_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** Users (runs) of a machine are forgotten after this long. */
const USER_RETENTION_MS = 24 * 3_600_000;
/** A resize without `from`: a work machine younger than this counts as "created after the caller looked". */
export const RECENT_REPLACEMENT_MS = 10 * 60_000;

const round2 = (n: number) => Math.round(n * 100) / 100;
const round1 = (n: number) => Math.round(n * 10) / 10;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

class Mutex {
  #tail: Promise<unknown> = Promise.resolve();
  run<T>(fn: () => Promise<T> | T): Promise<T> {
    const r = this.#tail.then(fn);
    this.#tail = r.catch(() => {});
    return r;
  }
}

function randomName(): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  return Array.from(randomBytes(8), (b) => alphabet[b % alphabet.length]).join("");
}

export function droneSlug(drone: string): string {
  return drone.replace(/^hatchery-(env-)?/, "").toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 6) || "drone";
}

/** Timestamp usable in branch and file names. */
export function stamp(d: Date): string {
  return d.toISOString().replace(/[:.]/g, "-");
}

/** Secrets that must never appear in a response or log line. */
export function makeRedactor(cfg: ComputeConfig): (s: string, extra?: string[]) => string {
  const secrets = [cfg.hetznerToken, cfg.tailnet?.apiKey ?? ""].filter((s) => s.length >= 4);
  return (s, extra = []) => {
    let out = s;
    for (const sec of [...secrets, ...extra.filter((x) => x && x.length >= 4)]) out = out.split(sec).join("***");
    return out;
  };
}

/** A learned core limit is used to flag offers for this long. */
const PROVIDER_LIMIT_TTL_MS = 7 * 24 * 3_600_000;

function errCode(err: unknown): string {
  const c = (err as { code?: unknown } | null)?.code;
  return typeof c === "string" ? c : "";
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}


// ---------------------------------------------------------------------------
// Shared low-level helpers (service + reaper)
// ---------------------------------------------------------------------------

/**
 * Machines at the provider that belong to this host. The provider project may
 * hold unrelated servers: the label selector restricts the query, and the
 * labels are checked again here, so a provider that ignored the selector can
 * never hand us someone else's server to delete.
 */
export async function ownMachines(deps: Pick<ComputeDeps, "provider" | "cfg">): Promise<ProviderMachine[]> {
  const host = deps.cfg.hostId;
  const listed = await deps.provider.list({ [LABEL.managed]: "true", [LABEL.host]: host });
  return listed.filter((m) => m.labels?.[LABEL.managed] === "true" && m.labels?.[LABEL.host] === host);
}

/**
 * Deletes at the provider, marks the ledger record, removes the key files. Returns the cost.
 * The provider delete only happens if the id is one of ownMachines(); otherwise
 * (already gone, or somehow not ours) only the ledger record is closed.
 */
export async function destroyRecord(deps: ComputeDeps, rec: MachineRecord, reason: string): Promise<number> {
  const now = (deps.now ?? (() => new Date()))();
  if ((await ownMachines(deps)).some((m) => m.id === rec.id)) {
    await deps.provider.destroy(rec.id);
  } else {
    (deps.log ?? console.log)(`[compute] ${rec.name} (${rec.id}) is not a machine of this host at the provider; closing the ledger record only`);
  }
  let updated = rec;
  try {
    updated = deps.ledger.updateMachine(rec.id, { destroyedAt: now.toISOString(), destroyReason: reason });
  } catch (err) {
    if (!(err instanceof RequestError && err.status === 404)) throw err;
  }
  await deps.ssh.removeKeyPair(deps.ledger.keysDir(), rec.name).catch(() => {});
  if (rec.tailnetHost && deps.tailnet) {
    // Ephemeral nodes vanish by themselves, but only after Headscale's inactivity timeout.
    await deps.tailnet.removeMachine(rec.tailnetHost).catch((err) => {
      (deps.log ?? console.log)(`[compute] ${rec.name}: tailnet node not removed (${err instanceof Error ? err.message : err}); it expires as an ephemeral node`);
    });
  }
  (deps.log ?? console.log)(`${msg.workerReabsorbed} [${rec.drone}] ${rec.name} (${reason})`);
  return round2(costSoFar(updated, now));
}

/** "booting" until the readiness probe succeeded; then "ready", or "retiring" once replaced. */
export function machineState(rec: MachineRecord): MachineState {
  if (rec.retiring) return "retiring";
  return rec.readyAt ? "ready" : "booting";
}

/**
 * The readiness probe succeeded: record it, and keep the one-work-machine rule.
 * Normally every other machine of the drone retires. But if a NEWER machine is
 * already the drone's ready work machine (this one's probe was interrupted,
 * e.g. by a service restart, and someone created another meanwhile), this one
 * retires instead. Used by the service's boot wait and the reaper's adoption.
 */
export function markReady(deps: ComputeDeps, rec: MachineRecord): MachineRecord {
  const now = (deps.now ?? (() => new Date()))();
  const log = deps.log ?? ((l: string) => console.log(l));
  const cur = deps.ledger.machine(rec.id);
  if (!cur || cur.destroyedAt || cur.id !== rec.id) throw new RequestError(`machine ${rec.name} was deleted while it booted`, 410);
  if (cur.readyAt) return cur;
  const readyAt = now.toISOString();
  const newer = deps.ledger
    .liveForDrone(cur.drone)
    .some((m) => m.id !== cur.id && m.readyAt && !m.retiring && Date.parse(m.createdAt) > Date.parse(cur.createdAt));
  const r = deps.ledger.updateMachine(cur.id, {
    readyAt,
    lastBusyAt: readyAt,
    ...(newer && !cur.retiring ? { retiring: true, retiredAt: readyAt } : {}),
  });
  log(`${msg.workerReady} [${r.drone}] ${r.name} ${r.ip}${newer ? " (a newer machine is the work machine already: retiring)" : ""}`);
  if (r.retiring) return r;
  // One work machine per drone: every other one retires (no longer handed
  // out; the reaper deletes it once idle at the end of its paid hour).
  for (const other of deps.ledger.liveForDrone(r.drone)) {
    if (other.id === r.id || other.retiring) continue;
    deps.ledger.updateMachine(other.id, { retiring: true, retiredAt: readyAt });
    log(`${msg.workerRetiring} [${r.drone}] ${other.name} (replaced by ${r.name})`);
  }
  return r;
}

// ---------------------------------------------------------------------------

/** host_status samples a machine whose last sample is older than this. */
const HOST_STATUS_SAMPLE_SEC = 60;

export class ComputeService {
  readonly deps: ComputeDeps;
  readonly cfg: ComputeConfig;
  private readonly now: () => Date;
  private readonly log: (line: string) => void;
  private readonly redact: (s: string, extra?: string[]) => string;
  private readonly mutex = new Mutex();
  /** Machines between the budget check and their ledger record. */
  private readonly pending = new Map<string, MachineRecord>();
  /** Per drone: the create that will become its work machine, so parallel creates share it. */
  private readonly inflight = new Map<string, Promise<MachineRecord>>();
  /**
   * Per machine id: its readiness probe. Runs in the background, independent
   * of the HTTP request that created the machine — if that request dies, the
   * probe still finishes and marks the machine ready (or deletes it).
   */
  private readonly booting = new Map<string, Promise<MachineRecord>>();
  private offerCache: { at: number; offers: Offer[] } | null = null;

  constructor(deps: ComputeDeps) {
    this.deps = deps;
    this.cfg = deps.cfg;
    this.now = deps.now ?? (() => new Date());
    this.log = deps.log ?? ((l) => console.log(l));
    this.redact = makeRedactor(deps.cfg);
  }

  // --- heartbeat / status ---------------------------------------------------

  heartbeat(run: string, drone: string): { ok: true } {
    if (!RUN_RE.test(run)) throw new RequestError("X-Hatchery-Run must be 1-128 chars [A-Za-z0-9._-]", 400);
    const existing = this.deps.ledger.state().runs.find((r) => r.id === run);
    if (existing && existing.drone !== drone) {
      throw new RequestError("this run id is already in use; generate a new X-Hatchery-Run", 409);
    }
    this.deps.ledger.heartbeat(run, drone, this.now());
    return { ok: true };
  }

  async hostStatus(drone: string) {
    // Fresh numbers for the caller: sample this drone's ready machines whose last
    // sample is older than HOST_STATUS_SAMPLE_SEC (in parallel, failures ignored).
    const now = this.now();
    const stale = this.deps.ledger
      .liveForDrone(drone)
      .filter((r) => r.readyAt && r.ip && !(r.samples?.length && now.getTime() - Date.parse(r.samples.at(-1)!.at) <= HOST_STATUS_SAMPLE_SEC * 1000));
    if (stale.length) await Promise.all(stale.map((r) => sampleMachine(this.deps, r, now).catch(() => false)));
    const [load1, load5] = loadavg();
    const cores = cpus().length;
    let diskFreeGb = 0;
    let diskTotalGb = 0;
    try {
      const st = statfsSync(this.deps.socketDir);
      diskFreeGb = round1((st.bavail * st.bsize) / 1e9);
      diskTotalGb = round1((st.blocks * st.bsize) / 1e9);
    } catch {}
    let runningDrones = 0;
    try {
      runningDrones = (await this.deps.docker.runningDrones()).length;
    } catch {}
    const b = this.budget();
    return {
      load1: round2(load1),
      load5: round2(load5),
      cores,
      freeCores: round1(Math.max(0, cores - load1)),
      diskFreeGb,
      diskTotalGb,
      memFreeGb: round1(freemem() / 1e9),
      runningDrones,
      liveMachines: this.deps.ledger.live().length,
      // This drone's machines with load, billing and idle state (no keys).
      machines: this.sorted(this.deps.ledger.liveForDrone(drone)).map((r) => ({
        name: r.name,
        type: r.type,
        ready: !!r.readyAt,
        state: machineState(r),
        ...this.statusOf(r),
        ...this.roleOf(r),
      })),
      spentTodayEur: b.spentTodayEur,
      budgetLeftEur: b.budgetLeftEur,
    };
  }

  budget(): { spentTodayEur: number; budgetLeftEur: number; dailyBudgetEur: number } {
    const now = this.now();
    const all = this.deps.ledger.state().machines;
    const live = all.filter((m) => !m.destroyedAt);
    return {
      spentTodayEur: round2(spentToday(all, now, this.deps.tz)),
      budgetLeftEur: round2(budgetLeft(this.cfg.limits, all, live, now, this.deps.tz)),
      dailyBudgetEur: this.cfg.limits.dailyBudgetEur,
    };
  }

  private async allOffers(): Promise<Offer[]> {
    const t = Date.now();
    if (this.offerCache && t - this.offerCache.at < OFFER_CACHE_MS) return this.offerCache.offers;
    let offers: Offer[];
    try {
      offers = await this.deps.provider.offers();
    } catch (err) {
      throw new RequestError(`provider: ${this.redact(errText(err))}`, 502);
    }
    this.offerCache = { at: t, offers };
    return offers;
  }

  /**
   * Offers within the limits. For every vCPU kind (shared, dedicated: Hetzner
   * limits them separately) whose create the provider refused for a project
   * limit within the last 7 days (ProviderLimit; Hetzner has no API for the
   * project limits), offers of that kind larger than the remaining core
   * headroom, and every type refused for it, carry `overCoreLimit: true`;
   * `providerLimits` says what is known (`providerLimit`: the newest).
   */
  async offers() {
    const offers = filterOffers(await this.allOffers(), this.cfg.limits);
    const t = this.now().getTime();
    const pls = this.deps.ledger.providerLimits().filter((pl) => t - Date.parse(pl.at) <= PROVIDER_LIMIT_TTL_MS);
    if (!pls.length) return { offers, limits: this.cfg.limits };
    const known: (ProviderLimit & { refusedTypes: string[]; coresInUseNow: number; headroomCores: number | null; note: string })[] = [];
    for (const pl of pls) {
      let inUse = pl.coresInUse;
      try {
        inUse = await this.projectCores(pl.cpuType);
      } catch {}
      const headroom = pl.maxCores >= 0 && inUse >= 0 ? Math.max(0, pl.maxCores - inUse) : null;
      const refused = pl.refusedTypes ?? [pl.type];
      known.push({
        ...pl,
        refusedTypes: refused,
        coresInUseNow: inUse,
        headroomCores: headroom,
        note:
          `On ${pl.at} Hetzner refused a ${pl.type} (${pl.requestedCores} ${pl.cpuType} cores) with ${pl.code}` +
          (pl.coresInUse >= 0 ? ` while ${pl.coresInUse} ${pl.cpuType} cores were in use, so the ${pl.cpuType} limit is at most ${pl.maxCores}` : "") +
          `. Refused for this limit: ${refused.join(", ")}. Offers marked overCoreLimit will probably be refused too; ` +
          `ask Levin to raise the limit in the Hetzner console.`,
      });
    }
    const over = (o: Offer) =>
      known.some((k) => (k.cpuType ? o.cpuType === k.cpuType : true) && (k.refusedTypes.includes(o.type) || (k.headroomCores !== null && o.cores > k.headroomCores)));
    const newest = [...known].sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).at(-1)!;
    return {
      offers: offers.map((o) => (over(o) ? { ...o, overCoreLimit: true } : o)),
      limits: this.cfg.limits,
      providerLimit: newest,
      providerLimits: known,
    };
  }

  /** Cores of all servers in the provider project (not only ours), optionally only of one vCPU kind. */
  private async projectCores(cpuType?: string): Promise<number> {
    const all = await this.deps.provider.list({});
    const byType = new Map((this.offerCache?.offers ?? []).map((o) => [o.type, o]));
    let n = 0;
    for (const m of all) {
      const kind = m.cpuType ?? byType.get(m.type)?.cpuType;
      if (cpuType && kind && kind !== cpuType) continue;
      n += m.cores ?? byType.get(m.type)?.cores ?? 0;
    }
    return n;
  }

  // --- machines -------------------------------------------------------------

  private own(drone: string, name: string): MachineRecord {
    const rec = this.deps.ledger.live().find((m) => m.name === name && m.drone === drone);
    if (!rec) throw new RequestError(`machine ${name} not found`, 404);
    return rec;
  }

  private statusOf(rec: MachineRecord): MachineStatus {
    const offered = this.offerCache ? filterOffers(this.offerCache.offers, this.cfg.limits) : undefined;
    return machineStatus(rec, this.cfg, this.now(), offered);
  }

  /** The drone's work machine first, retiring ones after it, each group oldest first. */
  private sorted(recs: MachineRecord[]): MachineRecord[] {
    return [...recs].sort((a, b) => Number(!!a.retiring) - Number(!!b.retiring) || Date.parse(a.createdAt) - Date.parse(b.createdAt));
  }

  private view(rec: MachineRecord): Machine {
    let privateKey = "";
    try {
      privateKey = readFileSync(rec.keyPath, "utf8");
    } catch {}
    const keyFile = `~/.ssh/hatchery-compute/${rec.name}`;
    return {
      name: rec.name,
      type: rec.type,
      ramGb: rec.ramGb ?? 0,
      ip: rec.ip,
      sshUser: "root",
      privateKey,
      keyFile,
      sshCommand: rec.ip
        ? `ssh -i ${keyFile} -o IdentitiesOnly=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null root@${rec.ip}`
        : "",
      dockerHost: rec.ip ? this.deps.ssh.dockerHostUrl(rec.ip) : "",
      agent: rec.agent,
      reason: rec.reason,
      createdAt: rec.createdAt,
      expiresAt: rec.expiresAt,
      ready: !!rec.readyAt,
      state: machineState(rec),
      ...(!rec.readyAt && !rec.retiring
        ? { bootingSec: Math.max(0, Math.round((this.now().getTime() - Date.parse(rec.createdAt)) / 1000)) }
        : {}),
      location: rec.location ?? this.cfg.location,
      ...(rec.placementNote ? { placementNote: rec.placementNote } : {}),
      costEur: round2(costSoFar(rec, this.now())),
      ...(rec.tailnetHost ? { tailnetHost: this.tailnetName(rec.tailnetHost) } : {}),
      ...this.statusOf(rec),
      ...this.roleOf(rec),
    };
  }

  /** active / createdBecause / handover notice of a machine. */
  private roleOf(rec: MachineRecord): { active: boolean; createdBecause?: string; notice?: string; replacedBy?: string } {
    const cur = this.workMachine(rec.drone);
    return {
      active: !!cur && cur.id === rec.id,
      ...(rec.createdBecause ? { createdBecause: rec.createdBecause } : {}),
      ...(rec.retiring ? this.handover(rec.drone) : {}),
    };
  }

  /** What an agent on a retiring machine must do: move to the drone's current work machine. */
  handover(drone: string): { notice: string; replacedBy?: string } {
    const cur = this.workMachine(drone);
    if (!cur) {
      return {
        notice:
          "This machine is retiring and the drone has no active work machine yet (a replacement may still be booting). " +
          "Call list again in a minute, then move your work to the new machine.",
      };
    }
    return {
      replacedBy: cur.name,
      notice:
        `This machine is retiring; the drone's machine is now ${cur.name} (${cur.type}). Push your branch to it: ` +
        `\`ssh ${cur.name} hatchery-workdir <agent>\` once, then \`git push --no-verify ${cur.name}:/work/<agent> HEAD:refs/heads/main\`, and continue there. ` +
        `Port forwards to this machine stop; start them again on ${cur.name}. Fetch anything you still need from here soon: ` +
        `it is deleted once idle at the end of its paid hour.`,
    };
  }

  private tailnetName(host: string): string {
    const d = this.deps.tailnet?.domain;
    return d ? `${host}.${d}` : host;
  }

  list(drone: string): { machines: Machine[] } {
    return { machines: this.sorted(this.deps.ledger.liveForDrone(drone)).map((r) => this.view(r)) };
  }

  /** The drone's current work machine: live, ready, not retiring (newest if several). */
  private workMachine(drone: string): MachineRecord | undefined {
    return this.deps.ledger
      .liveForDrone(drone)
      .filter((m) => m.readyAt && m.ip && !m.retiring)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
  }

  /** Records that `run` (agent) uses the machine now: counts as busy, shows up in `agents`. */
  private use(id: string, run: string | null, agent?: string): void {
    const now = this.now();
    try {
      this.deps.ledger.modifyMachine(id, (m) => {
        m.lastBusyAt = now.toISOString();
        if (!run) return;
        const cutoff = now.getTime() - USER_RETENTION_MS;
        const users = (m.users ?? []).filter((u) => u.run !== run && Date.parse(u.at) >= cutoff);
        const prev = m.users?.find((u) => u.run === run);
        users.push({ run, agent: agent || prev?.agent || `run-${run.slice(0, 8)}`, at: now.toISOString() });
        m.users = users;
      });
    } catch (err) {
      if (!(err instanceof RequestError && err.status === 404)) throw err;
    }
  }

  /**
   * The drone's work machine: an existing one is handed out (`reused: true`)
   * instead of creating one; parallel creates of one drone wait for the same
   * machine. There is no way to get a second one here: a different machine
   * only comes from resize (see replace()).
   */
  async create(drone: string, run: string, req: CreateRequest): Promise<{ machine: Machine; reused: boolean; note?: string }> {
    if (!RUN_RE.test(run)) throw new RequestError("X-Hatchery-Run must be 1-128 chars [A-Za-z0-9._-]", 400);
    if (!req || typeof req !== "object") throw new RequestError("body must be a JSON object", 400);
    const legacy = req as { force_new?: unknown; override?: unknown; from?: unknown };
    if (legacy.force_new !== undefined || legacy.override !== undefined || legacy.from !== undefined) {
      throw new RequestError(
        "force_new/override/from are gone: a drone has ONE shared work machine. To get a different one (bigger, or a fresh " +
          "one of the same size because this one is broken), call resize.",
        400,
      );
    }
    const agent = typeof req.agent === "string" ? req.agent : undefined;
    let existing = this.workMachine(drone);
    let waited = false;
    if (!existing) {
      // A machine being created or still booting (even one whose create request
      // died) becomes the work machine: wait for it instead of creating another.
      const pending = this.pendingFor(drone);
      if (pending) {
        waited = true;
        await pending.catch(() => undefined);
        existing = this.workMachine(drone);
      }
    }
    if (existing) {
      this.use(existing.id, run, agent);
      const fresh = this.deps.ledger.machine(existing.id) ?? existing;
      const wanted = req.type === undefined ? undefined : String(req.type);
      const note =
        (waited ? `It was still booting; waited until it was ready. ` : "") +
        `This is the drone's shared work machine; use your own folder /work/<agent> on it. ` +
        (wanted && wanted !== fresh.type
          ? `You asked for ${wanted}, it is ${fresh.type}: call resize only if list shows upgradeSuggested and the work is CPU/RAM-bound.`
          : "");
      return { machine: this.view(fresh), reused: true, note: note.trim() };
    }
    const first = !this.deps.ledger.state().machines.some((m) => m.drone === drone && !m.destroyedAt);
    const p = this.createRecord(drone, run, req, first ? "first work machine of the drone" : "no active work machine");
    this.track(drone, p);
    const rec = await p;
    return { machine: this.view(rec), reused: false, ...(rec.placementNote ? { note: rec.placementNote } : {}) };
  }

  /**
   * What a create of this drone should wait for instead of creating: a create
   * in flight, else the newest booting machine (not ready, not retiring). A
   * booting machine without a probe (the service restarted mid-boot) gets one.
   */
  private pendingFor(drone: string): Promise<MachineRecord> | undefined {
    const p = this.inflight.get(drone);
    if (p) return p;
    const rec = this.deps.ledger
      .liveForDrone(drone)
      .filter((m) => !m.readyAt && !m.retiring)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
    if (!rec) return undefined;
    return this.booting.get(rec.id) ?? this.resume(rec);
  }

  /**
   * Restarts the readiness probe of every live machine that never became ready
   * (called once at service start: a restart, e.g. a crash, cut the probe of a
   * create short). Each probe gets the rest of its boot time, at least
   * resumeMinSec; one that still fails is left to the reaper (boot-timeout).
   */
  resumeBooting(): number {
    let n = 0;
    for (const rec of this.deps.ledger.live()) {
      if (rec.readyAt || rec.retiring || this.booting.has(rec.id)) continue;
      this.log(`[compute] ${rec.name} [${rec.drone}] was still booting: probing it again`);
      this.resume(rec).catch(() => {});
      n++;
    }
    return n;
  }

  private resume(rec: MachineRecord): Promise<MachineRecord> {
    const remainingMs = Date.parse(rec.createdAt) + this.cfg.bootTimeoutSec * 1000 - this.now().getTime();
    const deadline = Date.now() + Math.max(remainingMs, (this.deps.resumeMinSec ?? 60) * 1000);
    return this.boot(rec, deadline, { deleteOnFail: false });
  }

  /** Registers the create that will become the drone's work machine, so others wait for it. */
  private track(drone: string, p: Promise<MachineRecord>): void {
    this.inflight.set(drone, p);
    p.catch(() => {}).finally(() => {
      if (this.inflight.get(drone) === p) this.inflight.delete(drone);
    });
  }

  /**
   * Replaces the drone's work machine (resize). One machine per drone is the
   * rule, so inside the service mutex:
   *
   *  - a replacement already being created for this drone is awaited and
   *    returned (`reused: true`): two agents resizing at once get one machine;
   *  - `from` (the machine the caller last saw) is no longer the work machine:
   *    the current one is returned — someone else already replaced it;
   *  - without `from`, a work machine younger than RECENT_REPLACEMENT_MS is
   *    returned for the same reason;
   *  - a replacement of the same type (the machine is broken: disk full,
   *    unreachable) needs only the reason;
   *  - otherwise a new machine is created only if the current one shows
   *    upgradeSuggested or the caller passes `override: true` (+ reason);
   *    else 403. The ground is stored as createdBecause.
   */
  private async replace(
    drone: string,
    run: string,
    req: ReplaceRequest,
    what: string,
  ): Promise<{ rec: MachineRecord; reused: boolean; note?: string }> {
    if (typeof req.reason !== "string" || !req.reason.trim()) {
      throw new RequestError(`${what} needs a reason: why one shared machine is not enough (it affects every agent of this drone)`, 400);
    }
    if (req.override !== undefined && typeof req.override !== "boolean") throw new RequestError("override must be a boolean", 400);
    if (req.from !== undefined && (typeof req.from !== "string" || !req.from)) throw new RequestError("from must be a machine name", 400);
    const agent = typeof req.agent === "string" ? req.agent : undefined;
    type Decision = { wait: Promise<MachineRecord>; why: string } | { reuse: MachineRecord; why: string } | { created: Promise<MachineRecord> };
    const d = await this.mutex.run((): Decision => {
      const pending = this.pendingFor(drone);
      if (pending) return { wait: pending, why: "another agent of this drone is already creating its new work machine (it is booting)" };
      const cur = this.workMachine(drone);
      let because: string;
      if (cur) {
        const ageMin = Math.max(0, Math.round((this.now().getTime() - Date.parse(cur.createdAt)) / 60_000));
        if (req.from !== undefined && req.from !== cur.name) {
          return { reuse: cur, why: `${req.from} was already replaced: ${cur.name} (${cur.type}) is the drone's work machine since ${ageMin} min` };
        }
        if (req.from === undefined && this.now().getTime() - Date.parse(cur.createdAt) < RECENT_REPLACEMENT_MS) {
          return { reuse: cur, why: `the drone's work machine ${cur.name} (${cur.type}) was created only ${ageMin} min ago` };
        }
        const st = this.statusOf(cur);
        if (req.type === cur.type) because = `replacement of ${cur.name} (same type ${cur.type}): ${req.reason!.trim()}`;
        else if (st.upgradeSuggested) because = `upgradeSuggested on ${cur.name}: ${st.upgradeReason}`;
        else if (req.override === true) because = `override: ${req.reason!.trim()}`;
        else {
          throw new LimitError(
            `${what} refused: ${cur.name} (${cur.type}) is the drone's shared work machine and does not show upgradeSuggested ` +
              `(load5 ${st.load5 ?? "not sampled yet"} on ${st.cores} cores, atLimitMinutes ${st.atLimitMinutes}, ` +
              `memUsedPct ${st.memUsedPct ?? "?"}, oomKills60m ${st.oomKills60m}). One machine per drone is the rule: share it, ` +
              `each agent in its own /work/<agent>. A new machine retires this one for every agent of the drone, so it needs ` +
              `upgradeSuggested, or override: true with a reason your lead or the user agreed to. (A broken machine — disk ` +
              `full, unreachable — is replaced by a resize to its own type ${cur.type}, with the reason.)`,
          );
        }
      } else {
        because = "no active work machine";
      }
      const { from: _from, override: _override, ...createReq } = req;
      const p = this.createRecord(drone, run, createReq, because);
      this.track(drone, p);
      return { created: p };
    });
    if ("created" in d) return { rec: await d.created, reused: false };
    let rec: MachineRecord;
    if ("wait" in d) {
      try {
        rec = await d.wait;
      } catch (err) {
        const status = err instanceof RequestError ? err.status : 502;
        throw new RequestError(`${d.why}, but that failed: ${this.redact(errText(err))}. Call list and decide again.`, status);
      }
    } else rec = d.reuse;
    this.use(rec.id, run, agent);
    rec = this.deps.ledger.machine(rec.id) ?? rec;
    const wanted = req.type === undefined ? "" : ` You asked for ${req.type}; it is ${rec.type}.`;
    return {
      rec,
      reused: true,
      note:
        `Not created: ${d.why}. Use ${rec.name}, it is the drone's shared work machine now (your own /work/<agent> on it).${wanted} ` +
        `If it really is not enough, check list (load, agents) and call again with from: "${rec.name}" and a reason.`,
    };
  }

  private async createRecord(drone: string, run: string, req: CreateRequest, createdBecause: string): Promise<MachineRecord> {
    if (req.type !== undefined && (typeof req.type !== "string" || !req.type)) {
      throw new RequestError("type must be a machine type from GET /offers", 400);
    }
    const type = req.type ?? this.cfg.defaultType;
    if (typeof req.reason !== "string" || !req.reason.trim()) {
      throw new RequestError("reason is required: say what the machine is for", 400);
    }
    if (req.reason.length > 500) throw new RequestError("reason is too long (max 500 chars)", 400);
    const agent = req.agent === undefined ? "agent" : req.agent;
    if (typeof agent !== "string" || agent.length > 64) throw new RequestError("agent must be a string of at most 64 chars", 400);
    if (req.max_hours !== undefined && typeof req.max_hours !== "number") {
      throw new RequestError("max_hours must be a number", 400);
    }

    const offers = await this.allOffers();
    const offer = offers.find((o) => o.type === type);
    if (!offer) {
      throw new RequestError(
        req.type === undefined
          ? `the default type ${type} (compute.defaultType) is not offered here; pass a type from GET /offers`
          : `unknown machine type ${type} (see GET /offers)`,
        400,
      );
    }
    const hours = clampHours(this.cfg.limits, req.max_hours);

    const name = `hc-${droneSlug(drone)}-${(this.deps.random ?? randomName)()}`;
    if (!NAME_RE.test(name)) throw new Error("generated machine name is invalid");
    const createdAt = this.now();
    const expiresAt = new Date(createdAt.getTime() + hours * 3_600_000);
    const keysDir = this.deps.ledger.keysDir();
    const draft: MachineRecord = {
      id: `pending:${name}`,
      name,
      provider: this.deps.provider.name,
      drone,
      agent,
      run,
      type: offer.type,
      cores: offer.cores,
      ramGb: offer.ramGb,
      eurPerHour: offer.eurPerHour,
      location: this.cfg.location,
      reason: req.reason.trim(),
      ip: "",
      createdAt: createdAt.toISOString(),
      expiresAt: expiresAt.toISOString(),
      keyPath: join(keysDir, name),
      createdBecause,
    };

    // Check + reserve atomically: parallel creates see each other's reservation.
    await this.mutex.run(() => this.reserve(draft, offer, hours, createdAt));

    let rec: MachineRecord;
    try {
      let tailnet: { authKey: string; loginServer: string; hostname: string } | undefined;
      if (this.deps.tailnet) {
        try {
          const k = await this.deps.tailnet.mintMachineKey(drone, name);
          tailnet = { authKey: k.authKey, loginServer: this.deps.tailnet.loginServer, hostname: k.hostname };
          draft.tailnetHost = k.hostname;
          draft.tailnetTag = k.tag;
        } catch (err) {
          throw new RequestError(
            `headscale refused a pre-auth key for this machine: ${this.redact(errText(err))}. ` +
              "Is the project's tag in the Headscale policy (tagOwners)? The host admin runs `hatchery compute acl`.",
            502,
          );
        }
      }
      const kp = await this.deps.ssh.generateKeyPair(keysDir, name);
      const userData = workerUserData({ publicKey: kp.publicKey, hostId: this.cfg.hostId, tailnet });
      const spec: CreateSpec = {
        name,
        type: offer.type,
        image: this.cfg.image,
        userData,
        labels: {
          [LABEL.managed]: "true",
          [LABEL.drone]: labelValue(drone),
          [LABEL.agent]: labelValue(agent),
          [LABEL.run]: labelValue(run),
          [LABEL.expires]: String(Math.floor(expiresAt.getTime() / 1000)),
          [LABEL.host]: this.cfg.hostId,
        },
      };
      let created: { id: string; ip: string };
      try {
        created = await this.place(spec, draft, offer, offers, req.type !== undefined, hours, createdAt);
      } catch (err) {
        await this.deps.ssh.removeKeyPair(keysDir, name).catch(() => {});
        throw err;
      }
      rec = { ...draft, id: created.id, ip: created.ip };
      // Record first, then drop the reservation — no await in between.
      this.deps.ledger.addMachine(rec);
    } finally {
      this.pending.delete(name);
    }
    this.log(
      `${msg.workerHatched} [${drone}] ${name} ${rec.type} ${rec.location} ${hours}h agent=${agent}: ${rec.reason} (because: ${createdBecause})` +
        (rec.placementNote ? ` [${rec.placementNote}]` : ""),
    );

    // Real time: the boot wait polls with real sleeps (deps.now may be a fake clock in tests).
    rec = await this.boot(rec, Date.now() + this.cfg.bootTimeoutSec * 1000, { deleteOnFail: true });
    this.use(rec.id, run, req.agent);
    return this.deps.ledger.machine(rec.id) ?? rec;
  }

  /** Limit + budget check for `offer`; on success `draft` is reserved (counts for parallel creates). Inside the mutex. */
  private reserve(draft: MachineRecord, offer: Offer, hours: number, now: Date): void {
    const ledgerAll = this.deps.ledger.state().machines;
    const reserved = [...this.pending.values()].filter((m) => m.name !== draft.name);
    const live = [...ledgerAll.filter((m) => !m.destroyedAt), ...reserved];
    checkCreate({
      limits: this.cfg.limits,
      offer,
      hours,
      drone: draft.drone,
      live,
      all: [...ledgerAll, ...reserved],
      now,
      tz: this.deps.tz,
    });
    Object.assign(draft, { type: offer.type, cores: offer.cores, ramGb: offer.ramGb, eurPerHour: offer.eurPerHour });
    this.pending.set(draft.name, draft);
  }

  /**
   * Creates the server at the provider, with the fallback chain:
   *
   *  1. the type in cfg.location, then in each of cfg.fallbackLocations (same
   *     network zone) where the type is offered — on "no capacity" (Hetzner
   *     resource_unavailable / placement_error / 412 / bare 503) or "type not
   *     available in this location";
   *  2. only if the caller did NOT name a type: each of cfg.fallbackTypes the
   *     same way, each type in every location before the next type. A
   *     fallback with less RAM than the asked type is never used (an agent is
   *     better off with a clear refusal than with a machine too small to build
   *     on). A project limit (resource_limit_exceeded, ...) on one type moves
   *     on to the next type too (another kind of vCPU has its own limit).
   *
   * A caller-named type that hits a project limit is a 403 at once; if every
   * type of the chain failed, 403 as well (no small machine). Any other
   * provider error is a 502. Every refusal is logged with drone, agent, type,
   * location and the provider's code. Sets draft.location/type/placementNote.
   */
  private async place(
    spec: CreateSpec,
    draft: MachineRecord,
    first: Offer,
    offers: Offer[],
    pinned: boolean,
    hours: number,
    now: Date,
  ): Promise<{ id: string; ip: string }> {
    const allowed = filterOffers(offers, this.cfg.limits);
    const types: Offer[] = [first];
    const skipped: string[] = [];
    if (!pinned) {
      for (const t of this.cfg.fallbackTypes) {
        const o = allowed.find((x) => x.type === t);
        if (!o || types.some((x) => x.type === o.type)) continue;
        if (o.ramGb < first.ramGb) {
          skipped.push(`${o.type} skipped (${o.ramGb} GB < ${first.ramGb} GB of ${first.type})`);
          continue;
        }
        types.push(o);
      }
    }
    const locations = [this.cfg.location, ...this.cfg.fallbackLocations.filter((l) => l !== this.cfg.location)];
    /** Per type: why it was not created ("project core limit (resource_limit_exceeded)", "no capacity in nbg1, fsn1"). */
    const why = new Map<string, string>();
    const tried: string[] = [];
    let limitErr: LimitError | null = null;
    const provider = this.deps.provider.name === "hetzner" ? "Hetzner" : this.deps.provider.name;
    const who = `[${draft.drone}] agent=${draft.agent}`;
    for (const [i, offer] of types.entries()) {
      if (i > 0) {
        try {
          await this.mutex.run(() => this.reserve(draft, offer, hours, now));
        } catch (err) {
          if (err instanceof LimitError) {
            tried.push(`${offer.type}: ${err.message}`);
            why.set(offer.type, "a hatchery limit");
            continue;
          }
          throw err;
        }
      }
      const noCapacity: string[] = [];
      for (const loc of locations) {
        if (offer.locations && !offer.locations.includes(loc)) continue;
        try {
          const created = await this.deps.provider.create({ ...spec, type: offer.type, location: loc });
          const elsewhere = loc !== this.cfg.location;
          const other = offer.type !== first.type;
          draft.location = loc;
          if (other) {
            draft.placementNote =
              `asked ${first.type}, got ${offer.type} (${offer.cores} ${offer.cpuType} vCPU / ${offer.ramGb} GB) because ` +
              `${first.type}: ${why.get(first.type) ?? "refused"}` +
              (tried.length ? `. Tried: ${tried.join("; ")}` : "");
          } else if (elsewhere) {
            draft.placementNote = `${tried.join("; ")}. Created in ${loc} instead (same network zone).`;
          }
          return created;
        } catch (err) {
          const kind = classifyCreateError(err);
          const code = errCode(err);
          this.log(
            `[compute] ${provider} refused ${offer.type} in ${loc} ${who}: ${code || "no code"} (${kind})` +
              (kind === "capacity" || kind === "location" ? "" : `: ${this.redact(errText(err)).slice(0, 200)}`),
          );
          if (kind === "limit") {
            const le = await this.limitRefusal(err, offer);
            if (pinned) throw le;
            limitErr = le;
            why.set(offer.type, `project ${/core|cpu/i.test(le.message) ? "core " : ""}limit (${code || "limit"})`);
            tried.push(`${offer.type}: project limit (${code || "limit"})`);
            break; // another location of the same project changes nothing
          }
          if (kind === "capacity" || kind === "location") {
            noCapacity.push(loc);
            tried.push(`${offer.type} in ${loc}: ${kind === "capacity" ? "no capacity" : "not available there"}${code ? ` (${code})` : ""}`);
            continue;
          }
          throw new RequestError(`provider refused to create the machine: ${this.redact(errText(err))}`, 502);
        }
      }
      if (!why.has(offer.type)) why.set(offer.type, noCapacity.length ? `no capacity in ${noCapacity.join(", ")}` : "not offered in any location");
    }
    if (pinned) {
      throw new RequestError(
        `${provider} has no capacity for ${first.type} right now (tried: ${tried.join("; ") || "no location offers it"}). ` +
          "Pick another type from offers, or omit type to allow the fallback types.",
        503,
      );
    }
    const chain = types.map((t) => `${t.type}: ${why.get(t.type) ?? "not tried"}`).concat(skipped).join("; ");
    this.log(`[compute] no machine for ${who}: ${chain}`);
    throw new LimitError(
      `No work machine could be created: ${chain}. Nothing smaller than ${first.ramGb} GB is created on purpose. ` +
        (limitErr ? `${limitErr.message} ` : "Try again in a few minutes. ") +
        "Stop and tell your lead or the user.",
    );
  }

  /** The provider refused for a project limit: remember what we know about it (offers flags), build the 403. */
  private async limitRefusal(err: unknown, offer: Offer): Promise<LimitError> {
    const code = errCode(err) || "resource_limit_exceeded";
    const detail = this.redact(errText(err));
    const cores = /core|cpu/i.test(detail) || code === "resource_limit_exceeded";
    let inUse: number | null = null;
    try {
      inUse = await this.projectCores(offer.cpuType);
    } catch {}
    if (cores) {
      this.deps.ledger.setProviderLimit({
        at: this.now().toISOString(),
        code,
        message: detail.slice(0, 300),
        type: offer.type,
        requestedCores: offer.cores,
        cpuType: offer.cpuType,
        coresInUse: inUse ?? -1,
        maxCores: inUse === null ? -1 : inUse + offer.cores - 1,
      });
    }
    const what = cores ? `${offer.cpuType} core` : code === "server_limit_exceeded" ? "server" : "resource";
    return new LimitError(
      `Hetzner project ${what} limit reached for ${offer.type} (${code}): ${detail}. The project has other servers or a low limit; ` +
        `ask Levin to raise it in the Hetzner console (project → Limits). ` +
        (inUse !== null ? `In use now: ${inUse} ${offer.cpuType} cores; this ${offer.type} needs ${offer.cores}. ` : "") +
        `offers now marks ${offer.type}${cores ? " and other types that will not fit" : ""} overCoreLimit; don't retry it.`,
    );
  }

  /** Background readiness probe of one machine, shared by everyone waiting for it (see `booting`). */
  private boot(rec: MachineRecord, deadline: number, opts: { deleteOnFail: boolean }): Promise<MachineRecord> {
    const cur = this.booting.get(rec.id);
    if (cur) return cur;
    const p = this.waitBoot(rec, deadline, opts.deleteOnFail);
    this.booting.set(rec.id, p);
    p.catch(() => {}).finally(() => {
      if (this.booting.get(rec.id) === p) this.booting.delete(rec.id);
    });
    return p;
  }

  private async waitBoot(rec: MachineRecord, deadline: number, deleteOnFail: boolean): Promise<MachineRecord> {
    const { name, drone } = rec;
    const deleted = deleteOnFail ? "; it was deleted" : "";
    try {
      while (!rec.ip && Date.now() < deadline) {
        await sleep(Math.min(this.deps.ipPollMs ?? 3000, Math.max(1, deadline - Date.now())));
        const pm = (await ownMachines(this.deps)).find((m) => m.id === rec.id);
        if (pm?.ip) rec = this.deps.ledger.updateMachine(rec.id, { ip: pm.ip });
      }
      const ready =
        !!rec.ip &&
        (await this.deps.ssh.waitReady({
          host: rec.ip,
          keyPath: rec.keyPath,
          timeoutSec: Math.max(1, Math.ceil((deadline - Date.now()) / 1000)),
          intervalSec: this.deps.readyIntervalSec,
        }));
      if (!ready) throw new RequestError(`machine ${name} did not become ready within ${this.cfg.bootTimeoutSec}s${deleted}`, 504);
    } catch (err) {
      if (deleteOnFail) await this.cleanupFailed(rec, "boot-timeout");
      if (err instanceof RequestError) {
        this.log(`${msg.workerBootFailed} [${drone}] ${name}`);
        throw err;
      }
      throw new RequestError(`machine ${name} failed to boot: ${this.redact(errText(err))}${deleted}`, 502);
    }
    return markReady({ ...this.deps, log: this.log }, rec);
  }

  private async cleanupFailed(rec: MachineRecord, reason: string): Promise<void> {
    try {
      await destroyRecord({ ...this.deps, log: this.log }, rec, reason);
    } catch (err) {
      // The reaper retries: the record stays live and never-ready.
      console.error(`[compute] could not delete ${rec.name} after ${reason}: ${this.redact(errText(err))}`);
    }
  }

  async destroy(drone: string, name: string, reason = "agent"): Promise<{ ok: true; costEur: number }> {
    const rec = this.own(drone, name);
    try {
      const costEur = await destroyRecord({ ...this.deps, log: this.log }, rec, reason);
      return { ok: true, costEur };
    } catch (err) {
      throw new RequestError(`deleting ${name} failed: ${this.redact(errText(err))}`, 502);
    }
  }

  /**
   * Runs `command` as root. With `workdir` it runs in /work/<workdir>, which is
   * created first (hatchery-workdir: a git repo that accepts pushes) if missing,
   * with the folder's .hatchery-env sourced and its Node version (hatchery-node)
   * on PATH.
   *
   * `background: true` starts the command detached (setsid nohup, stdin
   * /dev/null, output to a log file) and returns at once with its pid and log
   * path: for dev servers, watchers, long builds. The log is
   * /work/<workdir>/.hatchery-logs/<log_name>.log (without workdir:
   * /var/log/hatchery/<log_name>.log); log_name defaults to a timestamp.
   */
  async exec(
    drone: string,
    name: string,
    command: unknown,
    timeout?: unknown,
    workdir?: unknown,
    run: string | null = null,
    opts: { background?: unknown; log_name?: unknown } = {},
  ): Promise<ExecResponse> {
    const rec = this.own(drone, name);
    if (typeof command !== "string" || !command.trim()) throw new RequestError("command is required", 400);
    let t = EXEC_DEFAULT_SEC;
    if (timeout !== undefined) {
      if (typeof timeout !== "number" || !Number.isFinite(timeout) || timeout <= 0) {
        throw new RequestError("timeout_sec must be a positive number", 400);
      }
      if (timeout > EXEC_MAX_SEC) throw new RequestError(`timeout_sec is capped at ${EXEC_MAX_SEC}`, 400);
      t = timeout;
    }
    if (workdir !== undefined && (typeof workdir !== "string" || !WORKDIR_RE.test(workdir))) {
      throw new RequestError("workdir must be a folder name under /work: 1-64 chars [A-Za-z0-9._-], not starting with . or -", 400);
    }
    if (opts.background !== undefined && typeof opts.background !== "boolean") throw new RequestError("background must be a boolean", 400);
    const background = opts.background === true;
    if (opts.log_name !== undefined && (!background || typeof opts.log_name !== "string" || !WORKDIR_RE.test(opts.log_name))) {
      throw new RequestError("log_name (only with background) must be 1-64 chars [A-Za-z0-9._-], not starting with . or -", 400);
    }
    if (!rec.readyAt || !rec.ip) throw new RequestError(`machine ${name} is not ready yet`, 409);
    let script = command;
    let log = "";
    if (background) {
      const logDir = workdir !== undefined ? `${WORK_DIR}/${workdir}/${BG_LOG_DIR}` : BG_LOG_DIR_ROOT;
      log = `${logDir}/${typeof opts.log_name === "string" ? opts.log_name : `bg-${stamp(this.now())}`}.log`;
      script = backgroundScript(command, logDir, log);
    }
    if (workdir !== undefined) {
      const dir = `${WORK_DIR}/${workdir}`;
      // Older machines have no helper: fall back to a plain directory.
      // The helper also writes the folder's .hatchery-env (port range, compose project); it is sourced here,
      // and the folder's Node version (toolchain.ts) is put on PATH.
      script =
        `if [ ! -f '${dir}/${WORKDIR_ENV}' ] && command -v ${WORKDIR_HELPER} >/dev/null 2>&1; then ${WORKDIR_HELPER} '${workdir}' >/dev/null || exit 1; ` +
        `elif [ ! -d '${dir}' ]; then mkdir -p '${dir}' || exit 1; fi\ncd '${dir}' || exit 1\n` +
        `if [ -f ${WORKDIR_ENV} ]; then . ./${WORKDIR_ENV}; fi\n` +
        `printf '%s\\n' '${workdir}' > ${WORKDIR_USED} 2>/dev/null || true\n${NODE_ENV_SNIPPET}\n${script}`;
    }
    this.use(rec.id, run, typeof workdir === "string" ? workdir : undefined);
    try {
      const r = await this.deps.ssh.sshExec({ host: rec.ip, keyPath: rec.keyPath, command: script, timeoutSec: background ? Math.min(t, 300) : t });
      const retiring = this.deps.ledger.machine(rec.id)?.retiring;
      const handover = retiring ? this.handover(drone) : {};
      if (!background) return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr, ...handover };
      const pid = Number(/^hatchery-bg-pid (\d+)$/m.exec(r.stdout)?.[1] ?? NaN);
      if (r.exitCode !== 0 || !Number.isInteger(pid)) {
        return { exitCode: r.exitCode || 1, stdout: r.stdout, stderr: r.stderr || "could not start the background command", background: true, ...handover };
      }
      return {
        exitCode: 0,
        stdout: r.stdout.replace(/^hatchery-bg-pid \d+\n?/m, ""),
        stderr: r.stderr,
        background: true,
        pid,
        log,
        hint: `Running detached (own session, pid ${pid}). Output: \`tail -n 50 ${log}\`. Alive: \`kill -0 ${pid}\`. Stop: \`kill -- -${pid}\` (whole process group).`,
        ...handover,
      };
    } finally {
      this.use(rec.id, run);
    }
  }

  /**
   * Moves the drone to a machine of another type: creates the new one (it
   * becomes the work machine) and retires `name` and any other active one.
   * `name` is the machine the caller last saw (`from`): if it was already
   * replaced, or a replacement is being created, that one is returned instead
   * (`reused: true`). Needs a reason, and upgradeSuggested on the current
   * machine or `override` (see replace()); without `type`, or with the
   * current type, it is a fresh machine of the same size (the reason only). Nothing is copied: agents push their
   * branches to the new machine. The old machine stays reachable and is
   * deleted by the reaper once idle at the end of its paid hour.
   */
  async resize(drone: string, run: string, name: string, req: ResizeRequest) {
    const old =
      this.deps.ledger.live().find((m) => m.name === name && m.drone === drone) ??
      this.deps.ledger.state().machines.find((m) => m.name === name && m.drone === drone);
    if (!old) throw new RequestError(`machine ${name} not found`, 404);
    if (!req || typeof req !== "object") throw new RequestError("body must be a JSON object", 400);
    if (req.type !== undefined && (typeof req.type !== "string" || !req.type)) throw new RequestError("type must be a machine type from GET /offers", 400);
    const r = await this.replace(
      drone,
      run,
      {
        type: req.type ?? old.type,
        reason: typeof req.reason === "string" ? req.reason.slice(0, 500) : req.reason,
        agent: req.agent ?? old.agent,
        override: req.override,
        from: name,
      },
      "resize",
    );
    const retired = this.deps.ledger.liveForDrone(drone).filter((m) => m.retiring).map((m) => m.name);
    if (!r.reused) this.log(`${msg.workerResized} [${drone}] ${old.name} -> ${r.rec.name} (${r.rec.type})`);
    return {
      machine: this.view(r.rec),
      reused: r.reused,
      retiring: retired,
      note: r.reused
        ? r.note!
        : `${r.rec.name} is now the drone's work machine. ${retired.join(", ")} keep${retired.length === 1 ? "s" : ""} running until idle at the end ` +
          `of a paid hour: push your branches to ${r.rec.name}:/work/<agent> now and continue there; start port forwards again on ${r.rec.name}.`,
    };
  }

  // --- host-side administration (CLI / management socket) -------------------

  async listAll(opts: { all?: boolean } = {}): Promise<AdminRow[]> {
    const now = this.now();
    const records = this.deps.ledger.state().machines.filter((m) => opts.all || !m.destroyedAt);
    let atProvider: ProviderMachine[] | null = null;
    try {
      atProvider = await ownMachines(this.deps);
    } catch (err) {
      console.error(`[compute] provider list failed: ${this.redact(errText(err))}`);
    }
    const ids = new Set((atProvider ?? []).map((m) => m.id));
    const rows: AdminRow[] = records.map((m) => ({
      name: m.name,
      id: m.id,
      drone: m.drone,
      agent: m.agent,
      type: m.type,
      createdAt: m.createdAt,
      expiresAt: m.expiresAt,
      costEur: round2(costSoFar(m, now)),
      ready: !!m.readyAt,
      location: m.location ?? this.cfg.location,
      ...(m.destroyedAt
        ? {}
        : { retiring: !!m.retiring, idleMinutes: machineStatus(m, this.cfg, now).idleMinutes, load5: m.samples?.at(-1)?.load5 ?? null }),
      state: m.destroyedAt ? "destroyed" : atProvider && !ids.has(m.id) ? "missing" : "live",
      ...(m.destroyReason ? { destroyReason: m.destroyReason } : {}),
      ...(m.tailnetHost ? { tailnetHost: this.tailnetName(m.tailnetHost) } : {}),
    }));
    const known = new Set(this.deps.ledger.state().machines.map((m) => m.id));
    for (const pm of atProvider ?? []) {
      if (known.has(pm.id)) continue;
      const exp = Number(pm.labels[LABEL.expires]);
      rows.push({
        name: pm.name,
        id: pm.id,
        drone: pm.labels[LABEL.drone] ?? "?",
        agent: pm.labels[LABEL.agent] ?? "?",
        type: pm.type,
        createdAt: pm.createdAt.toISOString(),
        expiresAt: Number.isFinite(exp) ? new Date(exp * 1000).toISOString() : "",
        costEur: 0,
        ready: false,
        state: "foreign",
      });
    }
    return rows;
  }

  status() {
    return {
      ...this.budget(),
      limits: this.cfg.limits,
      liveMachines: this.deps.ledger.live().length,
      hostId: this.cfg.hostId,
      location: this.cfg.location,
      fallbackLocations: this.cfg.fallbackLocations,
      fallbackTypes: this.cfg.fallbackTypes,
      image: this.cfg.image,
      defaultType: this.cfg.defaultType,
      idleMinutes: this.cfg.idleMinutes,
      hourEndMinutes: this.cfg.hourEndMinutes,
      upgradeAfterMinutes: this.cfg.upgradeAfterMinutes,
    };
  }

  /**
   * Destroy any machine of this host by name or id, reason "manual". Only
   * ledger records and provider machines labelled hatchery.managed=true +
   * hatchery.host=<hostId> qualify; anything else in the provider project is a 404.
   */
  async destroyAny(name: string): Promise<{ ok: true; costEur: number }> {
    const rec = this.deps.ledger.live().find((m) => m.name === name || m.id === name);
    if (rec) return { ok: true, costEur: await destroyRecord({ ...this.deps, log: this.log }, rec, "manual") };
    const pm = (await ownMachines(this.deps)).find((m) => m.name === name || m.id === name);
    if (!pm) throw new RequestError(`machine ${name} not found`, 404);
    await this.deps.provider.destroy(pm.id);
    this.log(`${msg.workerForeign} ${pm.name} (manual)`);
    return { ok: true, costEur: 0 };
  }
}
