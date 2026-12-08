/**
 * ComputeService: the operations behind compute.sock (see docs/compute.mdx).
 *
 * Every drone-facing method takes the calling drone's name as its first
 * argument and only ever sees that drone's machines; anything else is a 404
 * that echoes only the name the caller sent. All provider errors pass through
 * redact() before they reach a response or a log line.
 */
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statfsSync } from "node:fs";
import { cpus, freemem, loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import type * as SshModule from "./ssh.ts";
import { rescueScript, workerUserData, WORK_DIR } from "./cloudinit.ts";
import { labelValue } from "./hetzner.ts";
import type { Ledger } from "./ledger.ts";
import { budgetLeft, checkCreate, clampHours, costSoFar, filterOffers, spentToday } from "./policy.ts";
import { LABEL, RequestError } from "./types.ts";
import type { ComputeConfig, ComputeProvider, MachineRecord, Offer, ProviderMachine } from "./types.ts";
import { msg } from "../zerg.ts";

export type Ssh = Pick<
  typeof SshModule,
  "generateKeyPair" | "removeKeyPair" | "sshExec" | "waitReady" | "gitSshCommand" | "dockerHostUrl"
>;

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}
export type GitRunner = (
  args: string[],
  opts?: { cwd?: string; env?: Record<string, string>; timeoutSec?: number },
) => Promise<GitResult>;

export interface ComputeDeps {
  cfg: ComputeConfig;
  provider: ComputeProvider;
  ledger: Ledger;
  docker: { runningDrones(): Promise<string[]> };
  ssh: Ssh;
  socketDir: string;
  now?: () => Date;
  /** Local git (host side) for resize/rescue transfers. Default: execFile("git"). */
  git?: GitRunner;
  /** git remote of a machine's /work. Default `ssh://root@<ip>/work`. */
  workRemote?: (ip: string) => string;
  log?: (line: string) => void;
  /** 8 chars [a-z0-9] for machine names. */
  random?: () => string;
  /** Poll interval while the provider has not assigned an IP yet. Default 3000. */
  ipPollMs?: number;
  /** Interval for the readiness probe. Default 5. */
  readyIntervalSec?: number;
  /** Wait before the one retry when the provider has no capacity (HTTP 412). Default 5000. */
  capacityRetryMs?: number;
  tz?: string;
}

export interface CreateRequest {
  type: string;
  reason: string;
  max_hours?: number;
  agent?: string;
}

export interface Machine {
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
  /** "live" | "destroyed" | "foreign" (at the provider, not in the ledger) | "missing" (in the ledger, not at the provider) */
  state: string;
  destroyReason?: string;
}

const OFFER_CACHE_MS = 10 * 60_000;
const EXEC_DEFAULT_SEC = 600;
const EXEC_MAX_SEC = 3600;
const RESCUE_TIMEOUT_SEC = 300;
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const RUN_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const RESCUE_BRANCH_RE = /^hatchery\/rescue-[A-Za-z0-9_-]+$/;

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
  return drone.replace(/^hatchery-/, "").toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 6) || "drone";
}

/** Timestamp usable in branch and file names. */
export function stamp(d: Date): string {
  return d.toISOString().replace(/[:.]/g, "-");
}

export const defaultGit: GitRunner = (args, opts = {}) =>
  new Promise((resolve) => {
    execFile(
      "git",
      args,
      {
        cwd: opts.cwd,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...(opts.env ?? {}) },
        timeout: (opts.timeoutSec ?? 600) * 1000,
        maxBuffer: 16 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        const code = err ? (typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : 1) : 0;
        resolve({ code, stdout: String(stdout), stderr: String(stderr) || (err && code === 1 ? err.message : "") });
      },
    );
  });

/** Secrets that must never appear in a response or log line. */
export function makeRedactor(cfg: ComputeConfig): (s: string, extra?: string[]) => string {
  const secrets = [cfg.hetznerToken].filter((s) => s.length >= 4);
  return (s, extra = []) => {
    let out = s;
    for (const sec of [...secrets, ...extra.filter((x) => x && x.length >= 4)]) out = out.split(sec).join("***");
    return out;
  };
}

/** Provider said "no capacity for this type here right now" (Hetzner: HTTP 412 resource_unavailable). */
function isNoCapacity(err: unknown): boolean {
  const e = err as { status?: unknown; code?: unknown } | null;
  return !!e && typeof e === "object" && (e.status === 412 || e.code === "resource_unavailable");
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function tail(s: string, n = 2000): string {
  return s.length > n ? s.slice(-n) : s;
}

// ---------------------------------------------------------------------------
// Shared low-level helpers (service + reaper)
// ---------------------------------------------------------------------------

export function workRemoteOf(deps: ComputeDeps, ip: string): string {
  return deps.workRemote ? deps.workRemote(ip) : `${deps.ssh.dockerHostUrl(ip)}${WORK_DIR}`;
}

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
  (deps.log ?? console.log)(`${msg.workerReabsorbed} [${rec.drone}] ${rec.name} (${reason})`);
  return round2(costSoFar(updated, now));
}

/**
 * Runs rescueScript on the machine. Returns the rescue branch, null if there
 * was nothing to save; throws if the machine could not be reached.
 */
export async function rescueOnMachine(
  deps: ComputeDeps,
  rec: MachineRecord,
  ts: string,
  opts: { connectTimeoutSec?: number; timeoutSec?: number } = {},
): Promise<string | null> {
  const r = await deps.ssh.sshExec({
    host: rec.ip,
    keyPath: rec.keyPath,
    command: rescueScript(ts),
    timeoutSec: opts.timeoutSec ?? RESCUE_TIMEOUT_SEC,
    connectTimeoutSec: opts.connectTimeoutSec,
  });
  if (r.exitCode !== 0) {
    throw new Error(`rescue on ${rec.name} failed (exit ${r.exitCode}): ${tail(r.stderr, 500).trim()}`);
  }
  const line = r.stdout.split("\n").map((l) => l.trim()).filter(Boolean).pop() ?? "";
  return RESCUE_BRANCH_RE.test(line) ? line : null;
}

async function git(deps: ComputeDeps, args: string[], opts: Parameters<GitRunner>[1], what: string, redactExtra: string[] = []) {
  const r = await (deps.git ?? defaultGit)(args, opts);
  if (r.code !== 0) {
    throw new Error(`${what} failed: ${makeRedactor(deps.cfg)(tail(r.stderr, 500).trim(), redactExtra)}`);
  }
  return r;
}

/** Fetches `branch` from the machine's /work into a fresh host-side bare repo. Caller removes `dir`. */
export async function fetchToScratch(deps: ComputeDeps, rec: MachineRecord, branch: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "hatchery-xfer-"));
  try {
    await git(deps, ["init", "--bare", "-q", dir], {}, "git init");
    await git(
      deps,
      ["-C", dir, "fetch", "-q", workRemoteOf(deps, rec.ip), `+refs/heads/${branch}:refs/heads/${branch}`],
      { env: { GIT_SSH_COMMAND: deps.ssh.gitSshCommand(rec.keyPath) } },
      `git fetch from ${rec.name}`,
    );
    return dir;
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

// ---------------------------------------------------------------------------

export class ComputeService {
  readonly deps: ComputeDeps;
  readonly cfg: ComputeConfig;
  private readonly now: () => Date;
  private readonly log: (line: string) => void;
  private readonly redact: (s: string, extra?: string[]) => string;
  private readonly mutex = new Mutex();
  /** Machines between the budget check and their ledger record. */
  private readonly pending = new Map<string, MachineRecord>();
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

  async hostStatus(_drone: string) {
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

  async offers() {
    return { offers: filterOffers(await this.allOffers(), this.cfg.limits), limits: this.cfg.limits };
  }

  // --- machines -------------------------------------------------------------

  private own(drone: string, name: string): MachineRecord {
    const rec = this.deps.ledger.live().find((m) => m.name === name && m.drone === drone);
    if (!rec) throw new RequestError(`machine ${name} not found`, 404);
    return rec;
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
      cores: rec.cores,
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
      costEur: round2(costSoFar(rec, this.now())),
    };
  }

  list(drone: string): { machines: Machine[] } {
    return { machines: this.deps.ledger.liveForDrone(drone).map((r) => this.view(r)) };
  }

  async create(drone: string, run: string, req: CreateRequest): Promise<{ machine: Machine }> {
    const rec = await this.createRecord(drone, run, req);
    return { machine: this.view(rec) };
  }

  private async createRecord(drone: string, run: string, req: CreateRequest): Promise<MachineRecord> {
    if (!RUN_RE.test(run)) throw new RequestError("X-Hatchery-Run must be 1-128 chars [A-Za-z0-9._-]", 400);
    if (!req || typeof req !== "object") throw new RequestError("body must be a JSON object", 400);
    if (typeof req.type !== "string" || !req.type) throw new RequestError("type is required (see GET /offers)", 400);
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
    const offer = offers.find((o) => o.type === req.type);
    if (!offer) throw new RequestError(`unknown machine type ${req.type} (see GET /offers)`, 400);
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
      reason: req.reason.trim(),
      ip: "",
      createdAt: createdAt.toISOString(),
      expiresAt: expiresAt.toISOString(),
      keyPath: join(keysDir, name),
    };

    // Check + reserve atomically: parallel creates see each other's reservation.
    await this.mutex.run(() => {
      const ledgerAll = this.deps.ledger.state().machines;
      const reserved = [...this.pending.values()];
      const live = [...ledgerAll.filter((m) => !m.destroyedAt), ...reserved];
      checkCreate({
        limits: this.cfg.limits,
        offer,
        hours,
        drone,
        live,
        all: [...ledgerAll, ...reserved],
        now: createdAt,
        tz: this.deps.tz,
      });
      this.pending.set(name, draft);
    });

    let rec: MachineRecord;
    try {
      const kp = await this.deps.ssh.generateKeyPair(keysDir, name);
      const userData = workerUserData({ publicKey: kp.publicKey, hostId: this.cfg.hostId });
      const spec = {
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
        try {
          created = await this.deps.provider.create(spec);
        } catch (err) {
          // Hetzner answers 412 resource_unavailable when a location has no
          // capacity for a type right now; it is often gone a few seconds later.
          if (!isNoCapacity(err)) throw err;
          await sleep(this.deps.capacityRetryMs ?? 5000);
          created = await this.deps.provider.create(spec);
        }
      } catch (err) {
        await this.deps.ssh.removeKeyPair(keysDir, name).catch(() => {});
        if (isNoCapacity(err)) {
          throw new RequestError(
            `${this.deps.provider.name === "hetzner" ? "Hetzner" : this.deps.provider.name} has no capacity for ${offer.type} in ${this.cfg.location} right now — pick another type from offers`,
            503,
          );
        }
        throw new RequestError(`provider refused to create the machine: ${this.redact(errText(err))}`, 502);
      }
      rec = { ...draft, id: created.id, ip: created.ip };
      // Record first, then drop the reservation — no await in between.
      this.deps.ledger.addMachine(rec);
    } finally {
      this.pending.delete(name);
    }
    this.log(`${msg.workerHatched} [${drone}] ${name} ${offer.type} ${hours}h agent=${agent}: ${rec.reason}`);

    const deadline = createdAt.getTime() + this.cfg.bootTimeoutSec * 1000;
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
      if (!ready) throw new RequestError(`machine ${name} did not become ready within ${this.cfg.bootTimeoutSec}s; it was deleted`, 504);
    } catch (err) {
      await this.cleanupFailed(rec, "boot-timeout");
      if (err instanceof RequestError) {
        this.log(`${msg.workerBootFailed} [${drone}] ${name}`);
        throw err;
      }
      throw new RequestError(`machine ${name} failed to boot: ${this.redact(errText(err))}; it was deleted`, 502);
    }
    rec = this.deps.ledger.updateMachine(rec.id, { readyAt: this.now().toISOString() });
    this.log(`${msg.workerReady} [${drone}] ${name} ${rec.ip}`);

    return rec;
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

  async exec(drone: string, name: string, command: unknown, timeout?: unknown) {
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
    if (!rec.readyAt || !rec.ip) throw new RequestError(`machine ${name} is not ready yet`, 409);
    const r = await this.deps.ssh.sshExec({ host: rec.ip, keyPath: rec.keyPath, command, timeoutSec: t });
    return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr };
  }

  async resize(drone: string, run: string, name: string, req: { type: string; reason?: string }) {
    const old = this.own(drone, name);
    if (!req || typeof req.type !== "string" || !req.type) throw new RequestError("type is required (see GET /offers)", 400);
    if (!old.readyAt || !old.ip) throw new RequestError(`machine ${name} is not ready yet`, 409);
    const now = this.now();
    const remainingH = (Date.parse(old.expiresAt) - now.getTime()) / 3_600_000;
    const hours = Math.min(this.cfg.limits.maxHours, Math.max(1, Math.ceil(remainingH)));

    const next = await this.createRecord(drone, run, {
      type: req.type,
      reason: req.reason?.trim() || `resize of ${name}: ${old.reason}`.slice(0, 500),
      max_hours: hours,
      agent: old.agent,
    });

    let carried: string | null = null;
    let scratch: string | undefined;
    try {
      carried = await rescueOnMachine(this.deps, old, stamp(now));
      if (carried) {
        const target = carried.replace(/^hatchery\/rescue-/, "hatchery/resize-");
        scratch = await fetchToScratch(this.deps, old, carried);
        await git(
          this.deps,
          ["-C", scratch, "push", "-q", workRemoteOf(this.deps, next.ip), `refs/heads/${carried}:refs/heads/${target}`],
          { env: { GIT_SSH_COMMAND: this.deps.ssh.gitSshCommand(next.keyPath) } },
          `git push to ${next.name}`,
        );
        const co = await this.deps.ssh.sshExec({
          host: next.ip,
          keyPath: next.keyPath,
          command: `git -C ${WORK_DIR} checkout -q '${target}'`,
          timeoutSec: 120,
        });
        if (co.exitCode !== 0) throw new Error(`checkout on ${next.name} failed: ${tail(co.stderr, 500).trim()}`);
        carried = target;
      }
    } catch (err) {
      await this.cleanupFailed(next, "resize-failed");
      throw new RequestError(
        `resize of ${name} failed while carrying work over: ${this.redact(errText(err))}. ${name} is kept; ${next.name} was deleted`,
        502,
      );
    } finally {
      if (scratch) rmSync(scratch, { recursive: true, force: true });
    }

    let oldCostEur: number | undefined;
    try {
      oldCostEur = await destroyRecord({ ...this.deps, log: this.log }, old, "resize");
    } catch (err) {
      console.error(`[compute] resize: deleting ${old.name} failed: ${this.redact(errText(err))}`);
    }
    this.log(`${msg.workerResized} [${drone}] ${old.name} -> ${next.name} (${next.type})`);
    return {
      machine: this.view(next),
      carriedBranch: carried,
      ...(oldCostEur !== undefined ? { oldCostEur } : { warning: `${old.name} could not be deleted yet; the reaper will retry` }),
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
      state: m.destroyedAt ? "destroyed" : atProvider && !ids.has(m.id) ? "missing" : "live",
      ...(m.destroyReason ? { destroyReason: m.destroyReason } : {}),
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
      image: this.cfg.image,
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

/** Ensure `<socketDir>/<drone>/rescue` exists and return it. */
export function rescueDir(socketDir: string, drone: string): string {
  const d = join(socketDir, drone, "rescue");
  mkdirSync(d, { recursive: true });
  return d;
}
