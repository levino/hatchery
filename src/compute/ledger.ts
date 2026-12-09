/**
 * Persistent compute state (machines, runs) as JSON at
 * `<dir>/state.json`. Everything is synchronous so that a single process
 * never interleaves a read-modify-write; each call reads fresh from disk.
 * Writes are atomic (tmp file + fsync + rename), dir 0700, file 0600.
 */

import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { RequestError } from "./types.ts";
import type { ComputeState, MachineRecord, ProviderLimit, RunRecord } from "./types.ts";

const DAY_MS = 24 * 3_600_000;
/** Dead runs are kept this long after they went stale. */
const RUN_RETENTION_MS = 7 * DAY_MS;
/** Destroyed machines are kept this long (cost history, audit). */
const MACHINE_RETENTION_MS = 30 * DAY_MS;

function emptyState(): ComputeState {
  return { version: 1, machines: [], runs: [] };
}

function isState(v: unknown): v is ComputeState {
  if (!v || typeof v !== "object") return false;
  const s = v as Record<string, unknown>;
  return (
    s.version === 1 &&
    Array.isArray(s.machines) &&
    (s.runs === undefined || Array.isArray(s.runs))
  );
}

export class Ledger {
  readonly dir: string;
  readonly file: string;

  constructor(dir: string) {
    this.dir = dir;
    this.file = join(dir, "state.json");
  }

  private ensureDir(path: string): void {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    chmodSync(path, 0o700);
  }

  /** Current state, loaded fresh from disk. Missing file = empty state. */
  state(): ComputeState {
    let raw: string;
    try {
      raw = readFileSync(this.file, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return emptyState();
      throw err;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = undefined;
    }
    if (!isState(parsed)) {
      const aside = `${this.file}.corrupt-${new Date().toISOString().replace(/[:.]/g, "-")}`;
      try {
        renameSync(this.file, aside);
        console.error(`[compute] ${this.file} is corrupt, moved to ${aside}; starting with empty state`);
      } catch (err) {
        console.error(`[compute] ${this.file} is corrupt and could not be moved aside: ${String(err)}`);
      }
      return emptyState();
    }
    // Older state files may still carry a `repos` field (removed code flow): ignored, dropped on the next save.
    return {
      version: 1,
      machines: parsed.machines,
      runs: parsed.runs ?? [],
      // Before per-cpuType limits there was a single providerLimit.
      ...(parsed.providerLimits
        ? { providerLimits: parsed.providerLimits }
        : (parsed as unknown as { providerLimit?: ProviderLimit }).providerLimit
          ? { providerLimits: [(parsed as unknown as { providerLimit: ProviderLimit }).providerLimit] }
          : {}),
    };
  }

  private save(state: ComputeState): void {
    this.ensureDir(this.dir);
    const tmp = `${this.file}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
    const data = JSON.stringify(state, null, 2) + "\n";
    try {
      const fd = openSync(tmp, "wx", 0o600);
      try {
        writeSync(fd, data);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, this.file);
    } catch (err) {
      if (existsSync(tmp)) unlinkSync(tmp);
      throw err;
    }
  }

  private mutate<T>(fn: (s: ComputeState) => T): T {
    const s = this.state();
    const result = fn(s);
    this.save(s);
    return result;
  }

  /** `<dir>/keys`, created with mode 0700. */
  keysDir(): string {
    const keys = join(this.dir, "keys");
    this.ensureDir(this.dir);
    this.ensureDir(keys);
    return keys;
  }

  addMachine(r: MachineRecord): void {
    this.mutate((s) => {
      if (s.machines.some((m) => m.id === r.id)) {
        throw new RequestError(`machine ${r.id} is already in the ledger`, 409);
      }
      s.machines.push(r);
    });
  }

  /** Applies `patch` to machine `id` (the id itself cannot change). 404 if unknown. */
  updateMachine(id: string, patch: Partial<MachineRecord>): MachineRecord {
    return this.mutate((s) => {
      const m = s.machines.find((x) => x.id === id);
      if (!m) throw new RequestError(`unknown machine ${id}`, 404);
      Object.assign(m, patch, { id });
      return m;
    });
  }

  /**
   * Read-modify-write of one machine in a single synchronous step, for fields
   * that are derived from their current value (samples, users). 404 if unknown.
   */
  modifyMachine(id: string, fn: (m: MachineRecord) => void): MachineRecord {
    return this.mutate((s) => {
      const m = s.machines.find((x) => x.id === id);
      if (!m) throw new RequestError(`unknown machine ${id}`, 404);
      fn(m);
      m.id = id;
      return m;
    });
  }

  /** Machine by name or provider id, live or destroyed; a live match wins, then the newest. */
  machine(nameOrId: string): MachineRecord | undefined {
    const hits = this.state().machines.filter((m) => m.id === nameOrId || m.name === nameOrId);
    hits.sort((a, b) => {
      const live = Number(!a.destroyedAt) - Number(!b.destroyedAt);
      if (live !== 0) return -live;
      return Date.parse(b.createdAt) - Date.parse(a.createdAt);
    });
    return hits[0];
  }

  /** Machines without destroyedAt. */
  live(): MachineRecord[] {
    return this.state().machines.filter((m) => !m.destroyedAt);
  }

  liveForDrone(drone: string): MachineRecord[] {
    return this.live().filter((m) => m.drone === drone);
  }

  /** Last limit refusal of the provider per cpuType (see ProviderLimit). */
  providerLimits(): ProviderLimit[] {
    return this.state().providerLimits ?? [];
  }

  /** The newest limit refusal of any cpuType. */
  providerLimit(): ProviderLimit | undefined {
    return [...this.providerLimits()].sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).at(-1);
  }

  /**
   * Records a refusal; replaces the record of the same cpuType and keeps the
   * types refused for it within `keepMs` (they stay marked overCoreLimit).
   */
  setProviderLimit(l: ProviderLimit, keepMs = 7 * 24 * 3_600_000): void {
    this.mutate((s) => {
      const all = s.providerLimits ?? [];
      const prev = all.find((x) => x.cpuType === l.cpuType);
      const keep = prev && Date.parse(l.at) - Date.parse(prev.at) <= keepMs ? (prev.refusedTypes ?? [prev.type]) : [];
      const refusedTypes = [...keep.filter((t) => t !== l.type), l.type];
      s.providerLimits = [...all.filter((x) => x.cpuType !== l.cpuType), { ...l, refusedTypes }];
    });
  }

  /** Records that run `run` of drone `drone` is alive at `now`. */
  heartbeat(run: string, drone: string, now: Date): void {
    this.mutate((s) => {
      const r = s.runs.find((x) => x.id === run);
      if (r) {
        r.drone = drone;
        r.lastSeen = now.toISOString();
      } else {
        s.runs.push({ id: run, drone, lastSeen: now.toISOString() } satisfies RunRecord);
      }
    });
  }

  /** True if `run` sent a heartbeat within the last `staleSec` seconds. Unknown runs are dead. */
  runAlive(run: string, staleSec: number, now: Date): boolean {
    const r = this.state().runs.find((x) => x.id === run);
    if (!r) return false;
    return now.getTime() - Date.parse(r.lastSeen) <= staleSec * 1000;
  }

  /**
   * Keeps the file small: drops runs dead for more than 7 days (unless a live
   * machine still references them) and destroyed machines older than 30 days.
   */
  pruneRuns(staleSec: number, now: Date): void {
    const t = now.getTime();
    this.mutate((s) => {
      const referenced = new Set(s.machines.filter((m) => !m.destroyedAt).map((m) => m.run));
      s.runs = s.runs.filter(
        (r) => referenced.has(r.id) || t - Date.parse(r.lastSeen) <= staleSec * 1000 + RUN_RETENTION_MS,
      );
      s.machines = s.machines.filter(
        (m) => !m.destroyedAt || t - Date.parse(m.destroyedAt) <= MACHINE_RETENTION_MS,
      );
    });
  }

}
