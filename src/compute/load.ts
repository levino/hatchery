/**
 * Load, billing and idle view of a work machine (pure functions, clock injected).
 *
 * The reaper samples every live machine once per cycle (SAMPLE_SCRIPT in
 * cloudinit.ts) and keeps the last SAMPLE_KEEP samples in the ledger. From
 * those, plus the create/exec calls the service saw, this module derives what
 * agents get in `list` / `host_status` and what the reaper decides on.
 *
 * Definitions (also in docs/compute.mdx):
 *   busy            a sample with load1 >= 0.2 * cores, or with an SSH session
 *                   running something other than the sampler (an agent's ssh, a
 *                   running exec, a DOCKER_HOST=ssh:// command; NOT a port forward,
 *                   `ssh -N`, which runs nothing); or a create/exec call through
 *                   the service (start and end of an exec)
 *   lastBusyAt      the latest of those moments (readyAt before the first one)
 *   idleMinutes     whole minutes since lastBusyAt
 *   atLimitMinutes  how long load5 >= cores has held without a break: from the
 *                   first of the consecutive at-limit samples up to the newest,
 *                   + 5 (load5 already covers the 5 minutes before a sample);
 *                   0 if the newest sample is below the limit or stale
 *   paidUntil       createdAt + billed (started) hours; Hetzner bills every
 *                   started hour in full
 */
import { hoursBilled } from "./policy.ts";
import type { ComputeConfig, LoadSample, MachineRecord } from "./types.ts";

export const SAMPLE_KEEP = 24;
/** A user (run) counts as "currently using" a machine this long after its last create/exec. */
export const USER_ACTIVE_MIN = 15;
export const BUSY_LOAD_FRACTION = 0.2;
/** Gap between two samples that breaks an at-limit streak. */
const STREAK_GAP_MS = 15 * 60_000;
const OOM_SUGGEST = 2;
/**
 * Upgrade path, smallest first: shared vCPU first (cx43 8/16 GB, cx53 16/32 GB),
 * dedicated (ccx33, ccx43) only when shared CPU is too slow.
 */
export const UPGRADE_LADDER = ["cx43", "cx53", "ccx33", "ccx43"];

const round1 = (n: number) => Math.round(n * 10) / 10;
const round2 = (n: number) => Math.round(n * 100) / 100;
const HOUR_MS = 3_600_000;

/** Parses SAMPLE_SCRIPT output. null if the essentials (load, cores) are missing. */
export function parseSample(stdout: string, at: Date): { sample: LoadSample; workDirs: string[] } | null {
  let load: number[] | null = null;
  let cores = 0;
  let memUsedPct = -1;
  let sshSessions = -1;
  let oomKills = -1;
  const workDirs: string[] = [];
  for (const raw of stdout.split("\n")) {
    const line = raw.trim();
    const [key, ...v] = line.split(/\s+/);
    const n = v.map(Number);
    if (key === "load" && n.length >= 3 && n.slice(0, 3).every(Number.isFinite)) load = n.slice(0, 3);
    else if (key === "cores" && Number.isInteger(n[0]) && n[0] > 0) cores = n[0];
    else if (key === "mem" && n.length >= 2 && n[0] > 0 && Number.isFinite(n[1])) {
      memUsedPct = Math.round(Math.min(100, Math.max(0, ((n[0] - n[1]) / n[0]) * 100)));
    } else if (key === "ssh" && Number.isInteger(n[0])) sshSessions = Math.max(0, n[0] - 1); // minus the sampler
    else if (key === "oom" && Number.isInteger(n[0])) oomKills = n[0];
    else if (key === "work" && v.length) workDirs.push(line.slice(5));
  }
  if (!load || !cores) return null;
  return {
    sample: { at: at.toISOString(), load1: load[0], load5: load[1], load15: load[2], cores, memUsedPct, sshSessions, oomKills },
    workDirs,
  };
}

export function isBusy(s: LoadSample): boolean {
  return s.load1 >= BUSY_LOAD_FRACTION * s.cores || s.sshSessions > 0;
}

/** The newest sample is recent enough to judge the machine by. */
export function sampleFresh(rec: MachineRecord, now: Date, cfg: Pick<ComputeConfig, "reapIntervalSec">): boolean {
  const last = rec.samples?.at(-1);
  if (!last) return false;
  return now.getTime() - Date.parse(last.at) <= Math.max(15 * 60_000, 3 * cfg.reapIntervalSec * 1000);
}

export function atLimitMinutes(samples: LoadSample[], now: Date): number {
  const newest = samples.at(-1);
  if (!newest || newest.load5 < newest.cores) return 0;
  if (now.getTime() - Date.parse(newest.at) > STREAK_GAP_MS) return 0;
  let first = newest;
  for (let i = samples.length - 2; i >= 0; i--) {
    const s = samples[i];
    if (s.load5 < s.cores || Date.parse(first.at) - Date.parse(s.at) > STREAK_GAP_MS) break;
    first = s;
  }
  return Math.round((Date.parse(newest.at) - Date.parse(first.at)) / 60_000) + 5;
}

/** End of the machine's current paid hour, and the minutes left in it. */
export function paidHour(rec: MachineRecord, now: Date): { paidUntil: Date; minutesLeft: number } {
  const created = Date.parse(rec.createdAt);
  const paidUntil = new Date(created + hoursBilled(new Date(created), now) * HOUR_MS);
  return { paidUntil, minutesLeft: Math.max(0, (paidUntil.getTime() - now.getTime()) / 60_000) };
}

export function idleMinutes(rec: MachineRecord, now: Date): number {
  const since = Date.parse(rec.lastBusyAt ?? rec.readyAt ?? rec.createdAt);
  return Math.max(0, Math.floor((now.getTime() - since) / 60_000));
}

export function activeAgents(rec: MachineRecord, now: Date): string[] {
  const t = now.getTime() - USER_ACTIVE_MIN * 60_000;
  return [...new Set((rec.users ?? []).filter((u) => Date.parse(u.at) >= t).map((u) => u.agent))];
}

function nextType(type: string, offered?: Set<string>): string | undefined {
  const i = UPGRADE_LADDER.indexOf(type);
  if (i < 0) return undefined;
  return UPGRADE_LADDER.slice(i + 1).find((t) => !offered || offered.has(t));
}

export interface MachineStatus {
  retiring: boolean;
  cores: number;
  load1: number | null;
  load5: number | null;
  load15: number | null;
  /** Mean load5 of the samples of the last 60 min. */
  loadAvg60m: number | null;
  atLimitMinutes: number;
  memUsedPct: number | null;
  oomKills60m: number;
  /** SSH sessions running a command or shell at the last sample (other than the sampler; port forwards don't count). */
  sshSessions: number | null;
  sampledAt: string | null;
  paidUntil: string;
  minutesLeftInPaidHour: number;
  idleMinutes: number;
  /** Agents that got it from create or ran exec on it in the last 15 min. */
  agents: string[];
  /** Folders in /work at the last sample (normally one per agent). */
  workDirs: string[];
  upgradeSuggested: boolean;
  upgradeReason?: string;
  suggestedType?: string;
}

export function machineStatus(
  rec: MachineRecord,
  cfg: Pick<ComputeConfig, "upgradeAfterMinutes">,
  now: Date,
  offered?: Set<string>,
): MachineStatus {
  const samples = rec.samples ?? [];
  const last = samples.at(-1);
  const hourAgo = now.getTime() - HOUR_MS;
  const recent = samples.filter((s) => Date.parse(s.at) >= hourAgo);
  const limit = atLimitMinutes(samples, now);
  let oom = 0;
  const withOom = recent.filter((s) => s.oomKills >= 0);
  if (withOom.length >= 2) oom = Math.max(0, withOom.at(-1)!.oomKills - withOom[0].oomKills);
  const reasons: string[] = [];
  if (limit >= cfg.upgradeAfterMinutes) reasons.push(`load5 >= ${last!.cores} cores for ${limit} min`);
  if (oom >= OOM_SUGGEST) reasons.push(`${oom} processes OOM-killed in the last 60 min`);
  const { paidUntil, minutesLeft } = paidHour(rec, now);
  const suggestedType = reasons.length ? nextType(rec.type, offered) : undefined;
  return {
    retiring: !!rec.retiring,
    cores: last?.cores ?? rec.cores,
    load1: last ? last.load1 : null,
    load5: last ? last.load5 : null,
    load15: last ? last.load15 : null,
    loadAvg60m: recent.length ? round2(recent.reduce((s, x) => s + x.load5, 0) / recent.length) : null,
    atLimitMinutes: limit,
    memUsedPct: last && last.memUsedPct >= 0 ? last.memUsedPct : null,
    oomKills60m: oom,
    sshSessions: last && last.sshSessions >= 0 ? last.sshSessions : null,
    sampledAt: last?.at ?? null,
    paidUntil: paidUntil.toISOString(),
    minutesLeftInPaidHour: round1(minutesLeft),
    idleMinutes: idleMinutes(rec, now),
    agents: activeAgents(rec, now),
    workDirs: rec.workDirs ?? [],
    upgradeSuggested: reasons.length > 0,
    ...(reasons.length ? { upgradeReason: reasons.join("; ") } : {}),
    ...(suggestedType ? { suggestedType } : {}),
  };
}
