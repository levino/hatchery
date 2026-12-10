/**
 * Load, billing and idle view of a machine (pure functions, clock injected).
 *
 * The reaper samples every live machine once per cycle (SAMPLE_SCRIPT in
 * cloudinit.ts) and keeps the last SAMPLE_KEEP samples in the ledger. From
 * those, plus the create/exec calls the service saw, this module derives what
 * agents see in `list` / `host_status` (information only) and what the reaper
 * decides on (idle).
 *
 * Definitions (also in docs/compute.mdx):
 *   busy            a sample with load1 >= 0.2 * cores, or with an SSH session
 *                   running something other than the sampler (an agent's ssh, a
 *                   running exec, a DOCKER_HOST=ssh:// command; NOT a port forward,
 *                   `ssh -N`, which runs nothing); or a create/exec call through
 *                   the service (start and end of an exec)
 *   lastBusyAt      the latest of those moments (readyAt before the first one)
 *   idleMinutes     whole minutes since lastBusyAt
 *   paidUntil       createdAt + billed (started) hours; Hetzner bills every
 *                   started hour in full
 */
import { hoursBilled } from "./policy.ts";
import type { ComputeConfig, LoadSample, MachineRecord } from "./types.ts";

export const SAMPLE_KEEP = 24;
export const BUSY_LOAD_FRACTION = 0.2;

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
    else if (key === "work" && v.length) workDirs.push(v[0]);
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

export interface MachineStatus {
  cores: number;
  load1: number | null;
  load5: number | null;
  load15: number | null;
  /** Mean load5 of the samples of the last 60 min. */
  loadAvg60m: number | null;
  memUsedPct: number | null;
  /** Processes the kernel OOM-killed in the last 60 min. */
  oomKills60m: number;
  /** SSH sessions running a command or shell at the last sample (other than the sampler; port forwards don't count). */
  sshSessions: number | null;
  sampledAt: string | null;
  /** Seconds since sampledAt (host_status takes a fresh sample when it is older than 60). */
  sampleAgeSec: number | null;
  paidUntil: string;
  minutesLeftInPaidHour: number;
  idleMinutes: number;
  /** Folders in /work at the last sample. */
  workDirs: string[];
}

/**
 * OOM kills since `since`: the sum of the counter's increases between
 * consecutive samples (a reboot resets it).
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

export function machineStatus(rec: MachineRecord, now: Date): MachineStatus {
  const samples = rec.samples ?? [];
  const last = samples.at(-1);
  const hourAgo = now.getTime() - HOUR_MS;
  const recent = samples.filter((s) => Date.parse(s.at) >= hourAgo);
  const { paidUntil, minutesLeft } = paidHour(rec, now);
  return {
    cores: last?.cores ?? rec.cores,
    load1: last ? last.load1 : null,
    load5: last ? last.load5 : null,
    load15: last ? last.load15 : null,
    loadAvg60m: recent.length ? round2(recent.reduce((s, x) => s + x.load5, 0) / recent.length) : null,
    memUsedPct: last && last.memUsedPct >= 0 ? last.memUsedPct : null,
    oomKills60m: oomKillsSince(samples, hourAgo),
    sshSessions: last && last.sshSessions >= 0 ? last.sshSessions : null,
    sampledAt: last?.at ?? null,
    sampleAgeSec: last ? Math.max(0, Math.round((now.getTime() - Date.parse(last.at)) / 1000)) : null,
    paidUntil: paidUntil.toISOString(),
    minutesLeftInPaidHour: round1(minutesLeft),
    idleMinutes: idleMinutes(rec, now),
    workDirs: rec.workDirs ?? [],
  };
}
