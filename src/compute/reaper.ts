/**
 * Cleanup for hatchery-compute (docs/compute.mdx, "Cleanup"). Only machines
 * labelled hatchery.managed=true AND hatchery.host=<cfg.hostId> are touched.
 *
 * A machine is deleted if
 *   1. its expiresAt (ledger, else label) is past                 -> "expired"
 *   2. its drone no longer runs, or its run is stale              -> "orphaned"
 *   3. it never became ready within bootTimeoutSec (+60 s grace)  -> "boot-timeout"
 *   4. it is at the provider but not in the ledger, older than
 *      bootTimeoutSec                                             -> "foreign"
 * Ledger records that are live but gone at the provider are marked "vanished".
 *
 * Before deleting a reachable ledger machine, /work is rescued: a rescue
 * branch is committed on the machine, fetched into a host-side scratch repo,
 * and bundled to <socketDir>/<drone>/rescue/<machine>-<ts>.bundle.
 */
import { rmSync } from "node:fs";
import { join } from "node:path";
import { LABEL, RequestError } from "./types.ts";
import type { MachineRecord } from "./types.ts";
import {
  destroyRecord,
  fetchToScratch,
  ownMachines,
  makeRedactor,
  rescueDir,
  rescueOnMachine,
  stamp,
  defaultGit,
  type ComputeDeps,
} from "./service.ts";
import { msg } from "../zerg.ts";

export type ReapRule = "expired" | "orphaned" | "boot-timeout" | "foreign" | "vanished";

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
  actions: ReapAction[];
}

const BOOT_GRACE_SEC = 60;
/** A record younger than this may legitimately not be listed yet. */
const VANISH_GRACE_MS = 120_000;
const RESCUE_CONNECT_SEC = 5;
const RESCUE_TIMEOUT_SEC = 120;

function judge(
  deps: ComputeDeps,
  rec: MachineRecord,
  now: Date,
  running: Set<string> | null,
): { rule: ReapRule; detail: string } | null {
  const cfg = deps.cfg;
  if (Date.parse(rec.expiresAt) <= now.getTime()) return { rule: "expired", detail: `expired at ${rec.expiresAt}` };
  if (running && !running.has(rec.drone)) return { rule: "orphaned", detail: "drone no longer runs" };
  if (!deps.ledger.runAlive(rec.run, cfg.runStaleSec, now)) {
    return { rule: "orphaned", detail: `run had no heartbeat for ${cfg.runStaleSec}s` };
  }
  if (!rec.readyAt && now.getTime() - Date.parse(rec.createdAt) > (cfg.bootTimeoutSec + BOOT_GRACE_SEC) * 1000) {
    return { rule: "boot-timeout", detail: `not ready after ${cfg.bootTimeoutSec}s` };
  }
  return null;
}

async function rescue(deps: ComputeDeps, rec: MachineRecord, now: Date, log: (l: string) => void): Promise<string[]> {
  if (!rec.ip || !rec.readyAt) return [];
  const redact = makeRedactor(deps.cfg);
  const out: string[] = [];
  const ts = stamp(now);
  let branch: string | null;
  try {
    branch = await rescueOnMachine(deps, rec, ts, { connectTimeoutSec: RESCUE_CONNECT_SEC, timeoutSec: RESCUE_TIMEOUT_SEC });
  } catch (err) {
    log(`[compute] rescue skipped for ${rec.name}: ${redact(err instanceof Error ? err.message : String(err))}`);
    return [];
  }
  if (!branch) return [];
  let scratch: string | undefined;
  try {
    scratch = await fetchToScratch(deps, rec, branch);
    const bundle = join(rescueDir(deps.socketDir, rec.drone), `${rec.name}-${ts}.bundle`);
    const r = await (deps.git ?? defaultGit)(["-C", scratch, "bundle", "create", "-q", bundle, `refs/heads/${branch}`]);
    if (r.code !== 0) throw new Error(`git bundle failed: ${r.stderr.trim().slice(-300)}`);
    out.push(bundle);
    log(`${msg.workerRescued} [${rec.drone}] ${rec.name} -> ${bundle}`);
  } catch (err) {
    log(`[compute] rescue of ${rec.name} failed: ${redact(err instanceof Error ? err.message : String(err))}`);
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
  if (out.length) {
    try {
      deps.ledger.updateMachine(rec.id, { rescued: [...(rec.rescued ?? []), ...out] });
    } catch {}
  }
  return out;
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
    const a: ReapAction = { name: rec.name, id: rec.id, drone: rec.drone, ...verdict, rescued: [], done: false };
    actions.push(a);
    if (dryRun) continue;
    a.rescued = await rescue(deps, rec, now, log);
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

  if (!dryRun) {
    try {
      deps.ledger.pruneRuns(cfg.runStaleSec, now);
    } catch (err) {
      if (!(err instanceof RequestError)) throw err;
    }
  }
  return { dryRun, checked: live.length + atProvider.filter((m) => !known.has(m.id)).length, actions };
}
