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
import type { ComputeConfig, LoadSample, MachineRecord, Offer, WorkDirUse } from "./types.ts";

export const SAMPLE_KEEP = 24;
/** A user (run) counts as "currently using" a machine this long after its last create/exec. */
export const USER_ACTIVE_MIN = 15;
export const BUSY_LOAD_FRACTION = 0.2;
/** Gap between two samples that breaks an at-limit streak. */
const STREAK_GAP_MS = 15 * 60_000;
/** Memory pressure: suggest an upgrade at once (no upgradeAfterMinutes wait) at this memUsedPct in two samples in a row. */
export const MEM_HIGH_PCT = 90;
/**
 * Upgrade path, smallest first: shared vCPU (cx43 8/16 GB, cx53 16/32 GB, the
 * default), then dedicated vCPU (ccx43, ccx53). A type off the ladder (a
 * fallback such as cpx51 or ccx33) moves to the first ladder type that is
 * bigger. With offer data, the suggestion must have more RAM (memory pressure)
 * or more cores (CPU) than the current type.
 */
export const UPGRADE_LADDER = ["cx43", "cx53", "ccx43", "ccx53"];

const round1 = (n: number) => Math.round(n * 10) / 10;
const round2 = (n: number) => Math.round(n * 100) / 100;
const HOUR_MS = 3_600_000;

/** Parses SAMPLE_SCRIPT output. null if the essentials (load, cores) are missing. */
export function parseSample(stdout: string, at: Date): { sample: LoadSample; workDirs: string[]; workUse: WorkDirUse[] } | null {
  let load: number[] | null = null;
  let cores = 0;
  let memUsedPct = -1;
  let sshSessions = -1;
  let oomKills = -1;
  const workDirs: string[] = [];
  const workUse: WorkDirUse[] = [];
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
    else if (key === "work" && v.length) {
      workDirs.push(v[0]);
      if (Number.isInteger(n[1]) && n[1] > 0) {
        workUse.push({ name: v[0], lastUsedAt: new Date(n[1] * 1000).toISOString(), lastUsedBy: v[2] || v[0] });
      }
    }
  }
  if (!load || !cores) return null;
  return {
    sample: { at: at.toISOString(), load1: load[0], load5: load[1], load15: load[2], cores, memUsedPct, sshSessions, oomKills },
    workDirs,
    workUse,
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

function nextType(rec: MachineRecord, memory: boolean, offered?: Set<string> | Offer[]): string | undefined {
  const i = UPGRADE_LADDER.indexOf(rec.type);
  const candidates = i >= 0 ? UPGRADE_LADDER.slice(i + 1) : UPGRADE_LADDER;
  const offers = Array.isArray(offered) ? new Map(offered.map((o) => [o.type, o])) : null;
  return candidates.find((t) => {
    if (offered instanceof Set) return offered.has(t);
    if (!offers) return true;
    const o = offers.get(t);
    if (!o) return false;
    const ram = rec.ramGb ?? 0;
    return memory ? o.ramGb > ram : o.cores > rec.cores || (o.cores === rec.cores && o.cpuType === "dedicated" && o.ramGb >= ram);
  });
}

/**
 * OOM kills since the newest sample before the last 60 min: the sum of the
 * counter's increases between consecutive samples (a reboot resets it).
 */
function oomKillsSince(samples: LoadSample[], since: number): number {
  let n = 0;
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1];
    const b = samples[i];
    if (Date.parse(b.at) < since || a.oomKills < 0 || b.oomKills < 0) continue;
    n += Math.max(0, b.oomKills - a.oomKills);
  }
  return n;
}

/** Minutes the last samples (consecutive, at most STREAK_GAP_MS apart, the newest fresh) stayed at >= MEM_HIGH_PCT. 0 below two samples. */
function memHighMinutes(samples: LoadSample[], now: Date): { minutes: number; pcts: number[] } {
  const newest = samples.at(-1);
  if (!newest || newest.memUsedPct < MEM_HIGH_PCT || now.getTime() - Date.parse(newest.at) > STREAK_GAP_MS) return { minutes: 0, pcts: [] };
  let first = newest;
  const pcts = [newest.memUsedPct];
  for (let i = samples.length - 2; i >= 0; i--) {
    const s = samples[i];
    if (s.memUsedPct < MEM_HIGH_PCT || Date.parse(first.at) - Date.parse(s.at) > STREAK_GAP_MS) break;
    first = s;
    pcts.unshift(s.memUsedPct);
  }
  if (pcts.length < 2) return { minutes: 0, pcts };
  return { minutes: Math.round((Date.parse(newest.at) - Date.parse(first.at)) / 60_000) + 5, pcts };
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
  /** Seconds since sampledAt (host_status takes a fresh sample when it is older than 60). */
  sampleAgeSec: number | null;
  paidUntil: string;
  minutesLeftInPaidHour: number;
  idleMinutes: number;
  /** Agents that got it from create or ran exec on it in the last 15 min. */
  agents: string[];
  /** Folders in /work at the last sample (normally one per agent). */
  workDirs: string[];
  /** Per /work folder: when and by whom it was last used (hatchery-workdir or exec), newest first. */
  workDirUse: WorkDirUse[];
  upgradeSuggested: boolean;
  upgradeReason?: string;
  suggestedType?: string;
}

export function machineStatus(
  rec: MachineRecord,
  cfg: Pick<ComputeConfig, "upgradeAfterMinutes">,
  now: Date,
  offered?: Set<string> | Offer[],
): MachineStatus {
  const samples = rec.samples ?? [];
  const last = samples.at(-1);
  const hourAgo = now.getTime() - HOUR_MS;
  const recent = samples.filter((s) => Date.parse(s.at) >= hourAgo);
  const limit = atLimitMinutes(samples, now);
  const oom = oomKillsSince(samples, hourAgo);
  const mem = memHighMinutes(samples, now);
  const reasons: string[] = [];
  // Memory pressure counts at once: a build that gets OOM-killed does not get faster by waiting.
  if (oom >= 1) reasons.push(`memory: ${oom} process${oom === 1 ? "" : "es"} OOM-killed in the last 60 min`);
  if (mem.minutes > 0) reasons.push(`memory: memUsedPct >= ${MEM_HIGH_PCT} for ~${mem.minutes} min (${mem.pcts.join("%, ")}%)`);
  const memory = reasons.length > 0;
  if (limit >= cfg.upgradeAfterMinutes) reasons.push(`cpu: load5 >= ${last!.cores} cores for ${limit} min`);
  const { paidUntil, minutesLeft } = paidHour(rec, now);
  const suggestedType = reasons.length ? nextType(rec, memory, offered) : undefined;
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
    sampleAgeSec: last ? Math.max(0, Math.round((now.getTime() - Date.parse(last.at)) / 1000)) : null,
    paidUntil: paidUntil.toISOString(),
    minutesLeftInPaidHour: round1(minutesLeft),
    idleMinutes: idleMinutes(rec, now),
    agents: activeAgents(rec, now),
    workDirs: rec.workDirs ?? [],
    workDirUse: [...(rec.workDirUse ?? [])].sort((a, b) => Date.parse(b.lastUsedAt) - Date.parse(a.lastUsedAt)),
    upgradeSuggested: reasons.length > 0,
    ...(reasons.length ? { upgradeReason: reasons.join("; ") } : {}),
    ...(suggestedType ? { suggestedType } : {}),
  };
}
