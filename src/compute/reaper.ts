/**
 * Cleanup for hatchery-compute (docs/compute.mdx, "Cleanup"). Only machines
 * labelled hatchery.managed=true AND hatchery.host=<cfg.hostId> are touched.
 *
 * Every cycle first samples each live, ready machine over SSH (load, cores,
 * memory, SSH sessions, OOM counter, /work folders; see load.ts) and keeps the
 * last SAMPLE_KEEP samples in the ledger.
 *
 * Hetzner bills every started hour, so deleting a machine early in a paid hour
 * saves nothing. "Hard" rules delete at once; "soft" rules only in the last
 * cfg.hourEndMinutes of the machine's current paid hour:
 *   hard  expired        expiresAt is past, or less than hourEndMinutes away
 *                        (so the next hour is never started)
 *   hard  boot-timeout   never ready within bootTimeoutSec (+60 s grace) — unless one
 *                        last probe finds it ready: then it is adopted (markReady),
 *                        e.g. after a service restart cut its boot probe short
 *   soft  orphaned       its drone no longer runs, or no run that used it is alive
 *   soft  idle-hour-end  idle for >= cfg.idleMinutes (needs a fresh sample)
 *   hard  retired        a retiring machine (replaced by resize): as soon as a sample
 *                        taken after it retired shows no SSH session (not in its
 *                        first RETIRED_GRACE_MIN minutes), at the latest
 *                        retiringMaxMinutes after it retired — not waiting for the
 *                        end of its paid hour (that rule is for the ACTIVE machine)
 *   hard  foreign        at the provider, not live in the ledger, older than bootTimeoutSec
 * Ledger records that are live but gone at the provider are marked "vanished".
 *
 * Before deleting a reachable ledger machine, /work is rescued into git bundles
 * (rescue.ts). Afterwards old rescue bundles are pruned.
 */
import { SAMPLE_SCRIPT } from "./cloudinit.ts";
import { idleMinutes, isBusy, paidHour, parseSample, SAMPLE_KEEP, sampleFresh } from "./load.ts";
import { pruneRescue, rescueMachine } from "./rescue.ts";
import { LABEL, RequestError } from "./types.ts";
import type { MachineRecord } from "./types.ts";
import { destroyRecord, markReady, ownMachines, makeRedactor, type ComputeDeps } from "./service.ts";
import { msg } from "../zerg.ts";

export type ReapRule = "expired" | "retired" | "idle-hour-end" | "orphaned" | "boot-timeout" | "foreign" | "vanished";

export interface ReapAction {
  name: string;
  id: string;
  drone: string;
  rule: ReapRule;
  detail: string;
  /** Bundle paths written before the delete. */
  rescued: string[];
  /** True once deleted (or, for "vanished", marked in the ledger). False in dry-run or on error. */
  done: boolean;
  error?: string;
}

export interface ReapReport {
  dryRun: boolean;
  checked: number;
  /** Machines sampled successfully this cycle (none in dry-run). */
  sampled: number;
  actions: ReapAction[];
  /** Rescue bundles deleted by retention. */
  pruned: string[];
}

const BOOT_GRACE_SEC = 60;
/** A retiring machine is not deleted for being idle in its first minutes. */
const RETIRED_GRACE_MIN = 3;
/** Last readiness probe before a boot-timeout delete. */
const ADOPT_PROBE_SEC = 15;
/** A record younger than this may legitimately not be listed yet. */
const VANISH_GRACE_MS = 120_000;
const RESCUE_CONNECT_SEC = 5;
const RESCUE_TIMEOUT_SEC = 120;
const SAMPLE_CONNECT_SEC = 5;
const SAMPLE_MIN_SPACING_MS = 4 * 60_000;
const SAMPLE_TIMEOUT_SEC = 20;

function runsAlive(deps: ComputeDeps, rec: MachineRecord, now: Date): boolean {
  const runs = new Set([rec.run, ...(rec.users ?? []).map((u) => u.run)]);
  return [...runs].some((r) => deps.ledger.runAlive(r, deps.cfg.runStaleSec, now));
}

export function judge(
  deps: ComputeDeps,
  rec: MachineRecord,
  now: Date,
  running: Set<string> | null,
): { rule: ReapRule; detail: string } | null {
  const cfg = deps.cfg;
  const windowMs = cfg.hourEndMinutes * 60_000;
  if (Date.parse(rec.expiresAt) - windowMs <= now.getTime()) return { rule: "expired", detail: `expires at ${rec.expiresAt}` };
  if (!rec.readyAt) {
    if (now.getTime() - Date.parse(rec.createdAt) > (cfg.bootTimeoutSec + BOOT_GRACE_SEC) * 1000) {
      return { rule: "boot-timeout", detail: `not ready after ${cfg.bootTimeoutSec}s` };
    }
    return null;
  }
  if (rec.retiring) {
    const since = Date.parse(rec.retiredAt ?? rec.readyAt);
    const mins = Math.floor((now.getTime() - since) / 60_000);
    if (mins >= cfg.retiringMaxMinutes) return { rule: "retired", detail: `retiring for ${mins} min (max ${cfg.retiringMaxMinutes})` };
    const last = rec.samples?.at(-1);
    // A short grace so agents that were just told to move can finish their last command.
    if (mins >= RETIRED_GRACE_MIN && last && Date.parse(last.at) >= since && sampleFresh(rec, now, cfg) && last.sshSessions === 0) {
      return { rule: "retired", detail: `retiring for ${mins} min, no SSH session in the last sample` };
    }
    return null;
  }
  // Soft rules: only at the end of the paid hour (the drone's active machine).
  const { minutesLeft } = paidHour(rec, now);
  if (minutesLeft > cfg.hourEndMinutes) return null;
  const left = `${Math.round(minutesLeft * 10) / 10} min left in the paid hour`;
  if (running && !running.has(rec.drone)) return { rule: "orphaned", detail: `drone no longer runs; ${left}` };
  if (!runsAlive(deps, rec, now)) {
    return { rule: "orphaned", detail: `no run that used it had a heartbeat for ${cfg.runStaleSec}s; ${left}` };
  }
  const idle = idleMinutes(rec, now);
  if (idle >= cfg.idleMinutes && sampleFresh(rec, now, cfg)) {
    return { rule: "idle-hour-end", detail: `idle for ${idle} min; ${left}` };
  }
  return null;
}

/** Samples one machine and stores the result. Returns false if it could not be sampled. */
export async function sampleMachine(deps: ComputeDeps, rec: MachineRecord, now: Date): Promise<boolean> {
  if (!rec.ip || !rec.readyAt) return false;
  let parsed: ReturnType<typeof parseSample> = null;
  try {
    const r = await deps.ssh.sshExec({
      host: rec.ip,
      keyPath: rec.keyPath,
      command: SAMPLE_SCRIPT,
      connectTimeoutSec: SAMPLE_CONNECT_SEC,
      timeoutSec: SAMPLE_TIMEOUT_SEC,
    });
    if (r.exitCode === 0) parsed = parseSample(r.stdout, now);
  } catch {}
  if (!parsed) return false;
  const { sample, workDirs, workUse } = parsed;
  try {
    deps.ledger.modifyMachine(rec.id, (m) => {
      // An on-demand sample (host_status) close to the previous one replaces it, so the
      // history keeps its ~reapInterval spacing (atLimitMinutes, the memory streak).
      const prev = m.samples ?? [];
      const last = prev.at(-1);
      const keep = last && Date.parse(sample.at) - Date.parse(last.at) < SAMPLE_MIN_SPACING_MS ? prev.slice(0, -1) : prev;
      m.samples = [...keep, sample].slice(-SAMPLE_KEEP);
      m.workDirs = workDirs;
      m.workDirUse = workUse;
      // hatchery-workdir (run over ssh from the drone, the host never saw it) registers its agent here.
      const users = [...(m.users ?? [])];
      for (const u of workUse) {
        const run = `workdir:${u.name}`;
        const i = users.findIndex((x) => x.run === run);
        if (i < 0) users.push({ run, agent: u.lastUsedBy, at: u.lastUsedAt });
        else if (Date.parse(users[i].at) < Date.parse(u.lastUsedAt)) users[i] = { run, agent: u.lastUsedBy, at: u.lastUsedAt };
      }
      if (workUse.length) m.users = users;
      if (isBusy(sample) && (!m.lastBusyAt || Date.parse(m.lastBusyAt) < now.getTime())) m.lastBusyAt = sample.at;
    });
  } catch (err) {
    if (!(err instanceof RequestError && err.status === 404)) throw err;
    return false;
  }
  return true;
}

export async function reap(deps: ComputeDeps, opts: { dryRun?: boolean } = {}): Promise<ReapReport> {
  const dryRun = !!opts.dryRun;
  const now = (deps.now ?? (() => new Date()))();
  const log = deps.log ?? ((l: string) => console.log(l));
  const redact = makeRedactor(deps.cfg);
  const cfg = deps.cfg;

  // Only labelled machines of this host, re-checked client-side (ownMachines).
  const atProvider = await ownMachines(deps);
  // If docker cannot be asked, skip the drone rule rather than kill everything.
  let running: Set<string> | null = null;
  try {
    running = new Set(await deps.docker.runningDrones());
  } catch (err) {
    log(`[compute] reaper: cannot list drones, skipping the drone rule: ${err instanceof Error ? err.message : String(err)}`);
  }

  const providerIds = new Set(atProvider.map((m) => m.id));
  let sampled = 0;
  if (!dryRun) {
    const toSample = deps.ledger.live().filter((m) => providerIds.has(m.id) && m.readyAt && m.ip);
    const ok = await Promise.all(toSample.map((m) => sampleMachine(deps, m, now).catch(() => false)));
    sampled = ok.filter(Boolean).length;
  }
  const all = deps.ledger.state().machines;
  const live = all.filter((m) => !m.destroyedAt);
  // A ledger record closed while its server is still at the provider counts as
  // not known: the server is ours (labelled) and still billed, so it goes too.
  const known = new Set(live.map((m) => m.id));
  const actions: ReapAction[] = [];

  for (const rec of live) {
    if (!providerIds.has(rec.id)) {
      if (now.getTime() - Date.parse(rec.createdAt) < VANISH_GRACE_MS) continue;
      const a: ReapAction = { name: rec.name, id: rec.id, drone: rec.drone, rule: "vanished", detail: "not at the provider any more", rescued: [], done: false };
      if (!dryRun) {
        deps.ledger.updateMachine(rec.id, { destroyedAt: now.toISOString(), destroyReason: "vanished" });
        await deps.ssh.removeKeyPair(deps.ledger.keysDir(), rec.name).catch(() => {});
        a.done = true;
        log(`${msg.workerVanished} [${rec.drone}] ${rec.name}`);
      }
      actions.push(a);
      continue;
    }
    const verdict = judge(deps, rec, now, running);
    if (!verdict) continue;
    if (verdict.rule === "boot-timeout" && rec.ip && !dryRun) {
      // Its probe may simply have been cut short (service restart): if the
      // machine is ready after all, adopt it instead of deleting it.
      const ready = await deps.ssh
        .waitReady({ host: rec.ip, keyPath: rec.keyPath, timeoutSec: ADOPT_PROBE_SEC, intervalSec: 5 })
        .catch(() => false);
      if (ready) {
        try {
          markReady({ ...deps, log }, rec);
          log(`[compute] reaper: ${rec.name} [${rec.drone}] was ready after all; adopted instead of deleted`);
          continue;
        } catch {}
      }
    }
    const a: ReapAction = { name: rec.name, id: rec.id, drone: rec.drone, ...verdict, rescued: [], done: false };
    actions.push(a);
    if (dryRun) continue;
    a.rescued = await rescueMachine(deps, rec, now, log, { connectTimeoutSec: RESCUE_CONNECT_SEC, timeoutSec: RESCUE_TIMEOUT_SEC });
    try {
      const fresh = deps.ledger.machine(rec.id) ?? rec;
      await destroyRecord({ ...deps, log }, fresh, verdict.rule);
      a.done = true;
    } catch (err) {
      a.error = redact(err instanceof Error ? err.message : String(err));
      log(`${msg.reaperFailed} [${rec.drone}] ${rec.name}: ${a.error}`);
    }
  }

  for (const pm of atProvider) {
    if (known.has(pm.id)) continue;
    if (now.getTime() - pm.createdAt.getTime() <= cfg.bootTimeoutSec * 1000) continue;
    const a: ReapAction = {
      name: pm.name,
      id: pm.id,
      drone: pm.labels[LABEL.drone] ?? "",
      rule: "foreign",
      detail: all.some((m) => m.id === pm.id) ? "closed in the ledger but still at the provider" : "at the provider but not in the ledger",
      rescued: [],
      done: false,
    };
    actions.push(a);
    if (dryRun) continue;
    try {
      await deps.provider.destroy(pm.id);
      a.done = true;
      log(`${msg.workerForeign} ${pm.name} (${pm.id})`);
    } catch (err) {
      a.error = redact(err instanceof Error ? err.message : String(err));
      log(`${msg.reaperFailed} ${pm.name}: ${a.error}`);
    }
  }

  let pruned: string[] = [];
  if (!dryRun) {
    try {
      deps.ledger.pruneRuns(cfg.runStaleSec, now);
    } catch (err) {
      if (!(err instanceof RequestError)) throw err;
    }
    pruned = pruneRescue(deps.socketDir, cfg, now, log);
  }
  return { dryRun, checked: live.length + atProvider.filter((m) => !known.has(m.id)).length, sampled, actions, pruned };
}
